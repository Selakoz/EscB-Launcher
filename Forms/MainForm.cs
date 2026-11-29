using System.Diagnostics;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;
using System.Windows.Forms;
using EscapeBook.Controls;
using EscapeBook.Models;
using EscapeBook.Services;

namespace EscapeBook.Forms;

internal sealed class MainForm : BaseDarkForm
{
    private const int HorizontalMargin = 32;
    private const int BottomMargin = 24;
    private const string DefaultWebsiteUrl = "https://escapebook.site/";

    private static readonly Regex NicknameRegex =
        new("^[A-Za-z0-9_]{3,16}$", RegexOptions.Compiled);

    private readonly LauncherService _launcherService = new();
    private readonly CancellationTokenSource _lifetimeCts = new();
    private readonly SettingsSession _session;
    private readonly BuildStatusService _statusService = new();

    private LauncherConfig? _config;
    private RoundedTextBox _nickBox = null!;
    private Label _lblAuthStatus = null!;
    private RoundedComboBox _buildsBox = null!;
    private Label _statusLabel = null!;
    private ModernProgressBar _progressBar = null!;
    private RoundedButton _playButton = null!;
    private RoundedButton _settingsButton = null!;
    private RoundedButton _websiteButton = null!;
    private PictureBox _bannerBox = null!;
    private Label _versionLabel = null!;

    private readonly UserSettings _settings;
    private readonly bool _isFirstLaunch;
    private BuildInfo _selectedBuild = new();
    private BuildStatus _selectedStatus = BuildStatus.NotInstalled;
    private Dictionary<string, BuildStatus> _statuses =
        new(StringComparer.OrdinalIgnoreCase);
    private Process? _gameProcess;
    private bool _busy;
    private bool _suppressBuildEvents;

    // ---- Secret builds reveal (Ctrl+Shift+S, this session only) ----
    private bool _showSecretBuilds;
    private Label? _secretToastLabel;
    private System.Windows.Forms.Timer? _secretToastTimer;

    // ---- Official website button debounce ----
    private DateTime _lastWebsiteClick = DateTime.MinValue;

    // ---- Secret build code buffer (typed on the main window) ----
    private string _codeBuffer = string.Empty;

    // ---- Authorization UI state ----
    private readonly ToolTip _toolTip = new();
    private RoundedButton _authTgButton = null!;
    private RoundedButton _authDsButton = null!;
    private RoundedButton _profileButton = null!;
    private ContextMenuStrip? _profileMenu;
    private ToolStripMenuItem? _linkTelegramItem;
    private ToolStripMenuItem? _linkDiscordItem;
    private bool _authorized;

    // ---- Nickname validation / auth status ----
    private string? _authMcNickname;
    private bool _authStatusGreen;
    private bool _nicknameValid;

    /// <summary>
    /// Height the 96-DPI layout needs at minimum. Used only as a fallback: when
    /// the DPI-scaled window does not fit the monitor's working area, the
    /// content table grows past the viewport and the content area scrolls
    /// instead of clipping the bottom rows (status/progress/play button).
    /// </summary>
    private const int ContentMinimumHeight = 470;

    public MainForm() : base(new Size(460, 510), allowMinimize: true)
    {
        TitleText = "EscB Client";
        Font = new Font("Segoe UI", 10f);

        // The 96-DPI design baseline lives in BaseDarkForm; repeating it here
        // documents that MainForm's whole layout is authored at 96 DPI and is
        // scaled by Windows (PerMonitorV2) at 125%, 150%, 200% and so on.
        this.FormBorderStyle = FormBorderStyle.FixedSingle;
        this.MaximizeBox = false;
        this.MinimizeBox = true;
        this.AutoScaleMode = AutoScaleMode.Dpi;
        this.AutoScaleDimensions = new SizeF(96f, 96f);
        CollapseTitleBar();

        _isFirstLaunch = !File.Exists(LauncherPaths.SettingsFile);
        _settings = SettingsService.Load();
        _session = new SettingsSession(_settings);

        // A missing file, an unset value or the legacy hardcoded 4 GB default
        // must follow the hardware policy: min(8 GB, total RAM - 2 GB).
        if (ApplyDefaultRamIfNeeded())
            _session.Save();

        BuildLayout();
        WireAutoSave();

        // React immediately to session save/clear from the auth dialog or settings.
        SessionManager.AuthChanged += SessionManager_AuthChanged;

        // Secret codes are typed directly on the main window (no dedicated input).
        KeyPreview = true;
        KeyPress += MainForm_KeyPress;
        KeyDown += MainForm_KeyDown;

        // Start in the unauthorized state; OnShown upgrades it when a valid
        // session for this machine (HWID match) is found.
        ApplyAuthState(false);
    }

    protected override void OnDpiChanged(DpiChangedEventArgs e)
    {
        base.OnDpiChanged(e);

        // WinForms has already rescaled the form and its layout tree at this
        // point. Only the two overlays positioned from pixel sizes need a nudge;
        // everything else is laid out by TableLayoutPanel/anchors.
        PositionSecretToast();
        PositionVersionLabel();
    }

    private void BuildLayout()
    {
        ContentArea.SuspendLayout();

        var root = new TableLayoutPanel
        {
            Dock = DockStyle.Top,
            BackColor = Theme.Background,
            Padding = new Padding(HorizontalMargin, 10, HorizontalMargin, BottomMargin),
            Margin = Padding.Empty
        };
        root.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));
        ContentArea.Controls.Add(root);

        // Dock=Fill would pin the table to the viewport, and at very high DPI on
        // a short monitor the fixed rows then overlap/clip at the bottom. Sizing
        // the table manually keeps the normal look (it fills the viewport) while
        // letting AutoScroll expose any content that no longer fits.
        ContentArea.AutoScroll = true;
        ContentArea.Resize += (_, _) => ResizeContentTable(root);
        ResizeContentTable(root);

        int row = 0;
        void Add(Control c, RowStyle style)
        {
            root.RowStyles.Add(style);
            root.SetRow(c, row);
            root.SetColumn(c, 0);
            root.Controls.Add(c);
            row++;
        }

        // ---- 1. Banner (centered horizontally, 380x95 => 4:1) ----
        // The banner sits in the middle cell of a 3x3 grid whose outer rows and
        // columns are equal percentages, so WinForms centres the fixed-size
        // image itself. No 96-DPI pixel maths is left to drift to the left edge
        // at 200% scaling.
        var bannerHost = new TableLayoutPanel
        {
            Dock = DockStyle.Top,
            Height = 105,
            BackColor = Theme.Background,
            Margin = new Padding(0, 0, 0, 8),
            ColumnCount = 3,
            RowCount = 3,
            Padding = Padding.Empty
        };
        bannerHost.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 50f));
        bannerHost.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        bannerHost.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 50f));
        bannerHost.RowStyles.Add(new RowStyle(SizeType.Percent, 50f));
        bannerHost.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        bannerHost.RowStyles.Add(new RowStyle(SizeType.Percent, 50f));

        _bannerBox = new PictureBox
        {
            Size = new Size(380, 95),
            SizeMode = PictureBoxSizeMode.Zoom,
            BackColor = Theme.Background,
            Margin = Padding.Empty,
            Padding = Padding.Empty,
            Anchor = AnchorStyles.None,
            Image = Branding.LoadBanner()
        };
        bannerHost.Controls.Add(_bannerBox, 1, 1);
        Add(bannerHost, new RowStyle(SizeType.Absolute, 105f));

        // ---- 2. Card: nickname + build version ----
        var card = new RoundedPanel
        {
            CornerRadius = 14,
            FillColor = Theme.Surface,
            BorderColor = Theme.Border,
            BorderSize = 1,
            Dock = DockStyle.Top,
            // Tall enough for both label rows + input rows + internal padding, so the
            // dropdown is never clipped at the bottom.
            Height = 172,
            Margin = new Padding(0, 0, 0, 8),
            Padding = new Padding(16)
        };

        var inner = new TableLayoutPanel
        {
            Dock = DockStyle.Fill,
            // Opaque surface colour: rounded controls blend their corners into the card
            // instead of painting black over a transparent parent.
            BackColor = Theme.Surface,
            Margin = Padding.Empty,
            Padding = Padding.Empty
        };
        inner.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));

        int r = 0;
        void AddInner(Control c, int marginBottom)
        {
            inner.RowStyles.Add(new RowStyle(SizeType.AutoSize, 100f));
            inner.SetRow(c, r);
            inner.SetColumn(c, 0);
            inner.Controls.Add(c);
            c.Margin = new Padding(0, 0, 0, marginBottom);
            c.Dock = DockStyle.Top;
            r++;
        }

        // Nickname header: field label on the left, auth status on the right.
        var nickHeader = new TableLayoutPanel
        {
            Dock = DockStyle.Top,
            AutoSize = true,
            BackColor = Theme.Surface,
            Margin = Padding.Empty,
            Padding = Padding.Empty,
            ColumnCount = 2,
            RowCount = 1
        };
        nickHeader.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        nickHeader.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));
        nickHeader.RowStyles.Add(new RowStyle(SizeType.AutoSize));

        var nickLabel = UiFactory.Label(
            nickHeader,
            "НИКНЕЙМ",
            new Font("Segoe UI", 9f, FontStyle.Bold),
            Theme.Muted,
            Theme.Surface);
        nickLabel.Anchor = AnchorStyles.Left | AnchorStyles.Top;
        nickLabel.Margin = Padding.Empty;
        nickHeader.Controls.Add(nickLabel, 0, 0);

        _lblAuthStatus = UiFactory.Label(
            nickHeader,
            "❌ Оффлайн аккаунт",
            new Font("Segoe UI", 8.5f),
            Theme.Danger,
            Theme.Surface);
        _lblAuthStatus.AutoSize = true;
        _lblAuthStatus.Anchor = AnchorStyles.Right | AnchorStyles.Top;
        _lblAuthStatus.TextAlign = ContentAlignment.MiddleRight;
        _lblAuthStatus.Margin = new Padding(8, 0, 0, 0);
        nickHeader.Controls.Add(_lblAuthStatus, 1, 0);

        AddInner(nickHeader, 4);

        _nickBox = new RoundedTextBox
        {
            PlaceholderText = "Введите никнейм",
            Text = _settings.Nickname,
            Height = 40,
            Font = new Font("Segoe UI", 10f)
        };
        _nickBox.Anchor = AnchorStyles.Left | AnchorStyles.Right | AnchorStyles.Top;
        _nickBox.InnerTextBox.KeyDown += NickBox_KeyDown;
        _nickBox.InnerTextBox.LostFocus += NickBox_LostFocus;
        AddInner(_nickBox, 12);

        var buildLabel = UiFactory.Label(
            inner,
            "ВЕРСИЯ СБОРКИ",
            new Font("Segoe UI", 9f, FontStyle.Bold),
            Theme.Muted,
            Theme.Surface);
        buildLabel.Anchor = AnchorStyles.Left | AnchorStyles.Top;
        AddInner(buildLabel, 4);

        _buildsBox = new RoundedComboBox
        {
            Height = 36,
            Font = new Font("Segoe UI", 10f),
            Formatter = item => (item as BuildListItem)?.LeftText ?? item?.ToString() ?? string.Empty,
            ItemBackColorSelector = item => item is BuildListItem buildItem
                ? BuildListItem.StatusBackColor(buildItem.Status)
                : Color.FromArgb(30, 30, 46),
            // Правая зона строки: статус сборки в круглых скобках.
            ItemRightTextSelector = item => (item as BuildListItem)?.RightText
        };
        _buildsBox.Anchor = AnchorStyles.Left | AnchorStyles.Right | AnchorStyles.Top;
        AddInner(_buildsBox, 0);

        card.Controls.Add(inner);
        Add(card, new RowStyle(SizeType.AutoSize));

        // ---- 3. Flexible spacer ----
        Add(
            new Panel
            {
                Dock = DockStyle.Fill,
                Margin = Padding.Empty
            },
            new RowStyle(SizeType.Percent, 100f));

        // ---- 4. Settings button ----
        var buttonRow = new TableLayoutPanel
        {
            Dock = DockStyle.Top,
            ColumnStyles =
            {
                new ColumnStyle(SizeType.AutoSize),
                new ColumnStyle(SizeType.AutoSize),
                new ColumnStyle(SizeType.Percent, 100f)
            },
            RowStyles = { new RowStyle(SizeType.Absolute, 38f) },
            Margin = new Padding(0, 0, 0, 8)
        };

        _settingsButton = new RoundedButton
        {
            Text = "Настройки",
            Width = 120,
            Height = 36,
            Font = new Font("Segoe UI", 10f, FontStyle.Bold),
            CornerRadius = 10,
            NormalBackColor = Theme.Surface,
            HoverBackColor = Theme.SurfaceHover,
            PressedBackColor = Color.FromArgb(19, 22, 29),
            BorderColor = Theme.Border,
            BorderSize = 1,
            ForeColor = Theme.Text,
            Anchor = AnchorStyles.Left | AnchorStyles.Top,
            // No margin: the button must use the whole 38px row without being clipped.
            Margin = Padding.Empty
        };
        _settingsButton.Click += (_, _) => OpenSettings();
        buttonRow.Controls.Add(_settingsButton, 0, 0);

        // ---- Official website button (opens the system default browser) ----
        _websiteButton = new RoundedButton
        {
            Text = "🌐 Сайт",
            Width = 100,
            Height = 36,
            Font = new Font("Segoe UI", 9.5f, FontStyle.Bold),
            CornerRadius = 10,
            BackColor = Color.FromArgb(11, 33, 31),        // #0B211F dark emerald
            NormalBackColor = Color.FromArgb(11, 33, 31),
            HoverBackColor = Color.FromArgb(11, 33, 31),
            PressedBackColor = Color.FromArgb(8, 24, 22),
            FlatStyle = FlatStyle.Flat,
            ForeColor = Color.FromArgb(76, 200, 214),      // #4CC8D6 ice
            Cursor = Cursors.Hand,
            Anchor = AnchorStyles.Left | AnchorStyles.Top,
            Margin = new Padding(8, 0, 0, 0)
        };
        _websiteButton.FlatAppearance.BorderSize = 0;
        _websiteButton.MouseEnter += (_, _) =>
        {
            _websiteButton.ForeColor = Color.FromArgb(240, 180, 41); // #F0B429 gold
            _websiteButton.Invalidate();
        };
        _websiteButton.MouseLeave += (_, _) =>
        {
            _websiteButton.ForeColor = Color.FromArgb(76, 200, 214);
            _websiteButton.Invalidate();
        };
        _websiteButton.Click += WebsiteButton_Click;
        SetToolTip(_websiteButton, DefaultWebsiteUrl);
        buttonRow.Controls.Add(_websiteButton, 1, 0);

        // ---- Auth area (right side of the settings row) ----
        var authArea = new FlowLayoutPanel
        {
            Dock = DockStyle.Fill,
            FlowDirection = FlowDirection.RightToLeft,
            WrapContents = false,
            BackColor = Theme.Background,
            Margin = Padding.Empty,
            Padding = Padding.Empty
        };

        // Profile button (authorized state): nickname + logout context menu.
        _profileButton = new RoundedButton
        {
            Text = "Профиль",
            Width = 150,
            Height = 36,
            Font = new Font("Segoe UI", 9.5f, FontStyle.Bold),
            CornerRadius = 10,
            NormalBackColor = Theme.Surface,
            HoverBackColor = Theme.SurfaceHover,
            PressedBackColor = Color.FromArgb(19, 22, 29),
            BorderColor = Theme.Accent,
            BorderSize = 1,
            ForeColor = Theme.Text,
            Margin = new Padding(8, 0, 0, 0),
            // FlowLayoutPanel positions the buttons; the anchor documents that
            // they belong to the top-right auth area.
            Anchor = AnchorStyles.Top | AnchorStyles.Right,
            Visible = false
        };
        _profileButton.Click += (_, _) => ShowProfileMenu();
        SetToolTip(_profileButton, "Ваш аккаунт");
        authArea.Controls.Add(_profileButton);

        // Embedded Assets/ds.png icon (cached); null -> 🎮 glyph fallback below.
        Image? discordIcon = Branding.LoadDiscordAuthIcon();

        _authDsButton = new RoundedButton
        {
            Text = discordIcon == null ? "🎮" : string.Empty,
            Image = discordIcon,
            Width = 46,
            Height = 36,
            Font = new Font("Segoe UI Emoji", 12f, FontStyle.Regular),
            CornerRadius = 10,
            NormalBackColor = Color.FromArgb(88, 101, 242), // Discord blurple
            HoverBackColor = Color.FromArgb(103, 115, 250),
            PressedBackColor = Color.FromArgb(70, 82, 220),
            ForeColor = Theme.Text,
            Margin = new Padding(8, 0, 0, 0),
            Anchor = AnchorStyles.Top | AnchorStyles.Right
        };
        _authDsButton.Click += AuthDiscord_Click;
        SetToolTip(_authDsButton, "Авторизоваться через Discord");
        authArea.Controls.Add(_authDsButton);

        // Embedded Assets/tg.png icon (cached); null -> ✈️ glyph fallback below.
        Image? telegramIcon = Branding.LoadTelegramAuthIcon();

        _authTgButton = new RoundedButton
        {
            // Icon when available, otherwise the ✈️ glyph (never crashes).
            Text = telegramIcon == null ? "✈️" : string.Empty,
            Image = telegramIcon,
            Width = 46,
            Height = 36,
            Font = new Font("Segoe UI Emoji", 12f, FontStyle.Regular),
            CornerRadius = 10,
            NormalBackColor = Theme.AccentSoft,
            HoverBackColor = Color.FromArgb(120, 162, 255),
            PressedBackColor = Color.FromArgb(70, 118, 230),
            ForeColor = Theme.Text,
            Margin = new Padding(8, 0, 0, 0),
            Anchor = AnchorStyles.Top | AnchorStyles.Right
        };
        _authTgButton.Click += AuthTelegram_Click;
        SetToolTip(_authTgButton, "Авторизоваться через Telegram");
        authArea.Controls.Add(_authTgButton);

        buttonRow.Controls.Add(authArea, 2, 0);
        // Outer row includes the 8px bottom margin, otherwise the inner row shrinks
        // to 30px and clips the 36px button.
        Add(buttonRow, new RowStyle(SizeType.Absolute, 46f));

        // ---- 5. Status + progress ----
        _statusLabel = UiFactory.Label(
            root,
            "Готов к запуску",
            new Font("Segoe UI", 9.5f),
            Theme.Muted,
            Theme.Background);
        _statusLabel.Anchor = AnchorStyles.Left | AnchorStyles.Top;
        _statusLabel.Margin = new Padding(0, 0, 0, 4);
        Add(_statusLabel, new RowStyle(SizeType.Absolute, 20f));

        _progressBar = new ModernProgressBar
        {
            Height = 8
        };
        _progressBar.Anchor = AnchorStyles.Left | AnchorStyles.Right | AnchorStyles.Top;
        _progressBar.Margin = new Padding(0, 0, 0, 10);
        Add(_progressBar, new RowStyle(SizeType.Absolute, 18f));
        // ---- 6. Play button (24px below it is the window edge) ----
        _playButton = new RoundedButton
        {
            Text = "ИГРАТЬ",
            Height = 58,
            Font = new Font("Segoe UI", 14f, FontStyle.Bold),
            CornerRadius = 14,
            ShowPlayIcon = true,
            ForeColor = Theme.Text,
            // The main action lives in the last (bottom) row: Left|Right keeps it
            // full-width and Bottom pins it to the window's bottom-right corner
            // instead of letting a rescaled location drift upwards.
            Anchor = AnchorStyles.Left | AnchorStyles.Right | AnchorStyles.Bottom
        };
        _playButton.Click += PlayButton_Click;
        _playButton.Margin = Padding.Empty;
        Add(_playButton, new RowStyle(SizeType.Absolute, 58f));

        ContentArea.ResumeLayout();

        // ---- Secret-builds toast (revealed with Ctrl+Shift+S, session only) ----
        _secretToastLabel = new Label
        {
            AutoSize = false,
            Size = new Size(360, 28),
            TextAlign = ContentAlignment.MiddleCenter,
            BackColor = Theme.Surface,
            ForeColor = Theme.Success,
            Font = new Font("Segoe UI", 9f, FontStyle.Bold),
            // Overlay positioned relative to the bottom edge by
            // PositionSecretToast(); anchoring it to the bottom keeps that
            // offset when only the window width changes.
            Anchor = AnchorStyles.Bottom | AnchorStyles.Left,
            Visible = false
        };
        ContentArea.Controls.Add(_secretToastLabel);
        _secretToastLabel.BringToFront();

        _secretToastTimer = new System.Windows.Forms.Timer { Interval = 4000 };
        _secretToastTimer.Tick += (_, _) => HideSecretToast();

        PositionSecretToast();
        AddVersionLabel();
    }

    /// <summary>
    /// Applies the hardware-based RAM default when the player has never chosen a
    /// value. This covers a missing user_settings.json and settings written by
    /// older builds that stored the hardcoded 4096 MB default.
    /// </summary>
    private bool ApplyDefaultRamIfNeeded()
    {
        bool legacyDefault =
            !_settings.RamMbUserSet &&
            _settings.RamMb == RamPolicy.LegacyDefaultRamMb;

        if (!_isFirstLaunch && _settings.RamMb > 0 && !legacyDefault)
            return false;

        int totalRamMb = SystemMemoryInfo.GetTotalPhysicalMemoryMb();
        int defaultRamMb = RamPolicy.ComputeDefaultRamMb(totalRamMb);

        if (_settings.RamMb == defaultRamMb)
            return false;

        _settings.RamMb = defaultRamMb;
        AppLog.Write(
            $"RAM default applied: total={totalRamMb}MB, allocated={defaultRamMb}MB");
        return true;
    }

    /// <summary>
    /// Small version marker pinned to the bottom-left corner of the window.
    /// </summary>
    private void AddVersionLabel()
    {
        Version? version = Assembly.GetExecutingAssembly().GetName().Version;

        _versionLabel = new Label
        {
            AutoSize = true,
            Text = version is null ? "v?" : $"v{version}",
            ForeColor = Color.FromArgb(76, 200, 214), // #4CC8D6
            BackColor = Color.Transparent,
            Font = new Font("Segoe UI", 8f),
            Anchor = AnchorStyles.Bottom | AnchorStyles.Left,
            Margin = Padding.Empty
        };

        Controls.Add(_versionLabel);
        _versionLabel.BringToFront();

        // Positioned from the actual (DPI-scaled) client height instead of a
        // 96-DPI coordinate captured before the window was scaled.
        PositionVersionLabel();
    }

    /// <summary>
    /// Keeps the version marker in the bottom-left corner after resize/DPI
    /// changes without relying on an absolute pre-scaling Location.
    /// </summary>
    private void PositionVersionLabel()
    {
        if (_versionLabel is null)
            return;

        _versionLabel.Left = LogicalToDeviceUnits(6);
        _versionLabel.Top = Math.Max(
            0,
            ClientSize.Height - _versionLabel.Height - LogicalToDeviceUnits(4));
    }

    /// <summary>
    /// Keeps the content table exactly as large as the visible content area
    /// (equivalent to Dock.Fill) but never smaller than the DPI-scaled minimum
    /// layout height. When the minimum does not fit the monitor's working area,
    /// Panel.AutoScroll takes over instead of clipping the last rows.
    /// </summary>
    private void ResizeContentTable(TableLayoutPanel table)
    {
        int minHeight = LogicalToDeviceUnits(ContentMinimumHeight);
        Size viewport = ContentArea.ClientSize;

        table.Width = Math.Max(1, viewport.Width);
        table.Height = Math.Max(minHeight, viewport.Height);
    }

    protected override void OnResize(EventArgs e)
    {
        base.OnResize(e);
        PositionSecretToast();
        PositionVersionLabel();
    }

    /// <summary>
    /// Persists every setting change instantly.
    /// </summary>
    private void WireAutoSave()
    {
        _nickBox.TextChanged += (_, _) =>
        {
            _settings.Nickname = _nickBox.Text;
            _session.SaveSoon();
            UpdateAuthStatus();
        };

        _buildsBox.SelectedIndexChanged += (_, _) =>
        {
            if (_suppressBuildEvents)
                return;

            if (_buildsBox.SelectedItem is BuildListItem item)
            {
                _selectedBuild = item.Build;
                _selectedStatus = item.Status;
                _settings.SelectedBuildId = item.BuildId;
                _session.Save();
                UpdatePlayButtonForSelectedBuild();
            }
        };
    }

    protected override async void OnShown(EventArgs e)
    {
        base.OnShown(e);

        // The bootstrapper (or updater/shortcut) starts this EXE while the
        // browser, Discord or another app may still own the foreground window.
        // Windows can then place the launcher lower in the Z-order, so grab the
        // foreground once the window is actually shown.
        ForceForeground();

        // The banner is centred by its TableLayoutPanel cell; after the window
        // has its final size/font scaling only the overlays need repositioning.
        PositionSecretToast();
        PositionVersionLabel();

        // Non-blocking session check: upgrades the UI to "authorized" when a
        // valid session for this machine exists.
        _ = InitializeAuthStateAsync();

        try
        {
            _config = await _launcherService.LoadConfigAsync();
            if (!IsDisposed)
                PopulateBuilds();
        }
        catch (Exception ex)
        {
            AppLog.Error("Config load", ex);
            if (!IsDisposed)
                SetStatus("Не удалось загрузить список сборок", Theme.Danger);
        }
    }

    // -------------------------------------------------------- authorization

    /// <summary>
    /// Brings the freshly shown launcher to the foreground even when another
    /// process (browser, Discord, ...) currently owns the foreground window.
    /// A plain Activate() can be ignored because of the Windows foreground lock,
    /// so the window briefly claims TopMost — a Z-order change Windows always
    /// honours — and releases it immediately. The launcher therefore behaves
    /// like a normal application afterwards and never stays on top.
    /// </summary>
    private void ForceForeground()
    {
        if (IsDisposed || !IsHandleCreated)
            return;

        try
        {
            if (WindowState == FormWindowState.Minimized)
                WindowState = FormWindowState.Normal;

            TopMost = true;   // briefly steal the foreground / Z-order
            TopMost = false;  // immediately return to normal window behaviour
            Activate();
            BringToFront();
        }
        catch (Exception ex)
        {
            // A focus quirk must never prevent the launcher from opening.
            AppLog.Error("ForceForeground", ex);
        }
    }

    /// <summary>
    /// Loads the saved session and validates it against the current HWID
    /// (computed off the UI thread). Missing/foreign session keeps the
    /// unauthorized state.
    /// </summary>
    private async Task InitializeAuthStateAsync()
    {
        try
        {
            SessionData? session = SessionManager.LoadSession();
            if (session == null)
                return;

            string hwid = await Task.Run(AuthService.GetHWID);

            if (IsDisposed)
                return;

            // Prefer the HWID that created the session (stored in
            // user_settings.json / auth_session.json); fall back to the value
            // computed for this machine.
            string deviceHwid = !string.IsNullOrWhiteSpace(session.HWID)
                ? session.HWID
                : (_settings.Hwid ?? string.Empty);
            if (string.IsNullOrWhiteSpace(deviceHwid))
                deviceHwid = hwid;

            SessionValidationResult validation =
                await AuthService.ValidateSessionAsync(session.SessionToken, deviceHwid);

            if (IsDisposed)
                return;

            if (validation.Status == SessionValidationStatus.Invalid)
            {
                // Revoked/expired token or HWID mismatch: drop the token and
                // the bound nickname, then force a fresh login.
                SessionManager.ClearSession();
                ApplyAuthState(false, clearNickname: true);
                SetStatus("Сессия недействительна — войдите заново", Theme.Warning);
                return;
            }

            if (validation.Status == SessionValidationStatus.Valid)
            {
                string nickname = string.IsNullOrWhiteSpace(validation.Nickname)
                    ? session.McNickname
                    : validation.Nickname;

                BackfillSessionAuth(session.SessionToken, deviceHwid);
                ApplyAuthState(true, nickname);
                return;
            }

            // Auth server unavailable: keep the existing offline behaviour and
            // trust the locally stored HWID instead of logging the player out.
            if (string.Equals(session.HWID, hwid, StringComparison.Ordinal))
            {
                BackfillSessionAuth(session.SessionToken, deviceHwid);
                ApplyAuthState(true, session.McNickname);
            }
        }
        catch (Exception ex)
        {
            AppLog.Error("Auth state init", ex);
        }
    }

    /// <summary>
    /// Mirrors the session token + HWID into user_settings.json for installs
    /// that authorized before one of the fields existed. Never logged.
    /// </summary>
    private void BackfillSessionAuth(string sessionToken, string hwid)
    {
        if (string.Equals(_settings.SessionToken, sessionToken, StringComparison.Ordinal) &&
            string.Equals(_settings.Hwid, hwid, StringComparison.Ordinal))
        {
            return;
        }

        _settings.SessionToken = sessionToken;
        _settings.Hwid = hwid;
        _session.Save();
    }

    /// <summary>
    /// Switches the whole UI between authorized and unauthorized states:
    /// auth buttons vs profile button, play/build controls locked or not.
    /// </summary>
    private void ApplyAuthState(bool authorized, string? nickname = null, bool clearNickname = false)
    {
        _authorized = authorized;

        _authTgButton.Visible = !authorized;
        _authDsButton.Visible = !authorized;
        _profileButton.Visible = authorized;

        if (authorized)
        {
            if (!string.IsNullOrWhiteSpace(nickname))
                _authMcNickname = nickname.Trim();

            _profileButton.Text = _authMcNickname ?? "Профиль";
        }
        else
        {
            _authMcNickname = null;
            _profileButton.Text = "Профиль";

            // Logout explicitly clears the field; the initial unauthorized
            // state keeps the nickname restored from settings.
            if (clearNickname)
                _nickBox.Text = string.Empty;
        }

        if (!_busy)
            _buildsBox.Enabled = authorized;

        if (authorized)
        {
            SetToolTip(_playButton, string.Empty);
            SetToolTip(_buildsBox, string.Empty);
            SetStatus("Готов к запуску", Theme.Muted);
        }
        else
        {
            const string hint = "Сначала авторизуйтесь через Telegram или Discord";
            SetToolTip(_playButton, hint);
            SetToolTip(_buildsBox, hint);
            SetStatus("Не авторизовано — войдите через Telegram или Discord", Theme.Warning);
        }

        // Auto-fills the nickname for an authorized session and refreshes the
        // status label, validation colours and play-button state.
        UpdateAuthStatus();
    }

    /// <summary>
    /// SessionManager raises this after the session file is saved or cleared.
    /// Keeping the indicator here makes the status update immediately after
    /// linking/logging out, even when the change comes from another dialog.
    /// </summary>
    private void SessionManager_AuthChanged(object? sender, EventArgs e)
    {
        if (IsDisposed)
            return;

        if (InvokeRequired)
        {
            TryBeginInvoke(() => SessionManager_AuthChanged(sender, e));
            return;
        }

        SessionData? session = SessionManager.LoadSession();

        // Keep the shared in-memory settings instance in sync with the token
        // and HWID already persisted by SessionManager, so a later settings
        // auto-save cannot overwrite them with stale values. Neither value is
        // ever logged.
        string sessionToken = session?.SessionToken ?? string.Empty;
        string sessionHwid = session?.HWID ?? string.Empty;
        if (!string.Equals(_settings.SessionToken, sessionToken, StringComparison.Ordinal) ||
            !string.Equals(_settings.Hwid, sessionHwid, StringComparison.Ordinal))
        {
            _settings.SessionToken = sessionToken;
            _settings.Hwid = sessionHwid;
            _session.SaveSoon();
        }

        if (session == null)
        {
            ApplyAuthState(false, clearNickname: true);
            return;
        }

        ApplyAuthState(true, session.McNickname);
    }

    /// <summary>
    /// Five-state indicator from the task table:
    /// offline+empty, offline+typed, authorized+auto-filled, authorized+equal,
    /// authorized+mismatch. Also refreshes nickname validation and play button.
    /// </summary>
    private void UpdateAuthStatus()
    {
        if (_lblAuthStatus is null || _nickBox is null)
            return;

        if (string.IsNullOrWhiteSpace(_authMcNickname))
        {
            _authStatusGreen = false;
            bool empty = string.IsNullOrWhiteSpace(_nickBox.Text);

            SetAuthStatus(
                "❌ Оффлайн аккаунт",
                Theme.Danger,
                empty
                    ? "Привяжите аккаунт через Telegram/Discord для входа на сервер"
                    : "С оффлайн аккаунтом нельзя зайти на сервер");
        }
        else
        {
            // Case 3: authorized account with an empty field is auto-filled.
            if (string.IsNullOrWhiteSpace(_nickBox.Text))
                _nickBox.Text = _authMcNickname;

            // Minecraft nicknames are case-insensitive.
            if (string.Equals(
                    _nickBox.Text.Trim(),
                    _authMcNickname,
                    StringComparison.OrdinalIgnoreCase))
            {
                _authStatusGreen = true;
                SetAuthStatus(
                    "✅ Авторизованный аккаунт",
                    Theme.Success,
                    "Можно заходить на сервер");
            }
            else
            {
                _authStatusGreen = false;
                SetAuthStatus(
                    "❌ Оффлайн аккаунт",
                    Theme.Danger,
                    "Никнейм не совпадает с привязанным аккаунтом. Войти на сервер нельзя");
            }
        }

        UpdateNicknameValidation();
        UpdatePlayEnabled();
    }

    private void SetAuthStatus(string text, Color color, string tooltip)
    {
        _lblAuthStatus.Text = text;
        _lblAuthStatus.ForeColor = color;
        SetToolTip(_lblAuthStatus, tooltip);
    }

    /// <summary>
    /// Sets a tooltip without letting a WinForms ToolTip handle-creation
    /// failure escape as an unhandled UI-thread exception. WinForms can throw a
    /// NullReferenceException from <c>ToolTip.CreateHandle</c> when the first
    /// SetToolTip call arrives from a focus event while the form is still
    /// starting up; the launcher must never show an error dialog for that.
    /// </summary>
    private void SetToolTip(Control control, string text)
    {
        if (IsDisposed || control.IsDisposed)
            return;

        try
        {
            _toolTip.SetToolTip(control, text);
        }
        catch (Exception ex)
        {
            AppLog.Error("ToolTip", ex);
        }
    }

    /// <summary>
    /// Real-time Minecraft nickname validation: 3-16 letters/digits/underscore.
    /// Invalid values highlight the field and lock the primary action.
    /// </summary>
    private void UpdateNicknameValidation()
    {
        if (_nickBox is null)
            return;

        string nickname = _nickBox.Text.Trim();
        _nicknameValid = NicknameRegex.IsMatch(nickname);
        _nickBox.IsInvalid = !_nicknameValid;

        if (_nicknameValid)
        {
            SetToolTip(_nickBox, string.Empty);
        }
        else if (nickname.Length > 0)
        {
            SetToolTip(
                _nickBox,
                "Никнейм: 3–16 символов (A-Z, a-z, 0-9, _)");
        }
        else
        {
            SetToolTip(_nickBox, "Введите никнейм");
        }
    }

    private void UpdatePlayEnabled()
    {
        if (_playButton is null)
            return;

        _playButton.Enabled =
            !_busy &&
            _gameProcess == null &&
            _authorized &&
            _authStatusGreen &&
            _nicknameValid;
    }

    /// <summary>
    /// Placeholder disappears on focus (native TextBox behaviour). On blur an
    /// empty field is restored to the linked Minecraft nickname.
    /// </summary>
    private void NickBox_LostFocus(object? sender, EventArgs e)
    {
        if (string.IsNullOrWhiteSpace(_nickBox.Text) &&
            !string.IsNullOrWhiteSpace(_authMcNickname))
        {
            _nickBox.Text = _authMcNickname;
        }

        UpdateAuthStatus();
    }

    private void AuthTelegram_Click(object? sender, EventArgs e) => OpenAuthDialog(AuthChannel.Telegram);

    private void AuthDiscord_Click(object? sender, EventArgs e) => OpenAuthDialog(AuthChannel.Discord);

    /// <summary>
    /// Opens the OTP dialog in the requested channel mode. Both modes share the
    /// nickname/OTP fields and the server-side HWID auto-trust on confirm.
    /// </summary>
    private void OpenAuthDialog(AuthChannel channel)
    {
        if (_busy || _gameProcess != null)
            return;

        try
        {
            using var dialog = new InlineAuthDialog(_nickBox.Text.Trim(), channel);
            if (dialog.ShowDialog(this) != DialogResult.OK || IsDisposed)
                return;

            // Sync the authorized nickname with the launcher settings (autosave).
            _nickBox.Text = dialog.McNickname;
            _settings.Nickname = dialog.McNickname;
            _session.SaveSoon();

            ApplyAuthState(true, dialog.McNickname);
        }
        catch (Exception ex)
        {
            AppLog.Error("Auth dialog", ex);
            SetStatus("Не удалось открыть окно авторизации", Theme.Danger);
        }
    }

    private void ShowProfileMenu()
    {
        BuildProfileMenu();
        _profileMenu?.Show(_profileButton, new Point(0, _profileButton.Height));

        // Query linked accounts asynchronously; the menu is already visible and
        // link items update in place (logout always works).
        _ = RefreshLinkMenuItemsAsync();
    }

    /// <summary>
    /// Builds the dark profile menu: link items (hidden until the async lookup
    /// confirms they are missing), separator, then logout.
    /// </summary>
    private void BuildProfileMenu()
    {
        if (_profileMenu != null)
            return;

        _profileMenu = new ContextMenuStrip
        {
            ShowImageMargin = false,
            BackColor = Theme.Surface,
            ForeColor = Theme.Text,
            Font = Theme.Font(9.5f)
        };

        _linkTelegramItem = CreateMenuItem("Привязать Telegram");
        _linkDiscordItem = CreateMenuItem("Привязать Discord");
        _linkTelegramItem.Visible = false;
        _linkDiscordItem.Visible = false;
        _linkTelegramItem.Click += (_, _) => ShowLinkInstructions(LinkAccountKind.Telegram);
        _linkDiscordItem.Click += (_, _) => ShowLinkInstructions(LinkAccountKind.Discord);

        var logoutItem = CreateMenuItem("Выйти из аккаунта");
        logoutItem.Click += (_, _) => PerformLogout();

        _profileMenu.Items.Add(_linkTelegramItem);
        _profileMenu.Items.Add(_linkDiscordItem);
        _profileMenu.Items.Add(new ToolStripSeparator());
        _profileMenu.Items.Add(logoutItem);
    }

    private static ToolStripMenuItem CreateMenuItem(string text)
    {
        var item = new ToolStripMenuItem(text)
        {
            BackColor = Theme.Surface,
            ForeColor = Theme.Text
        };
        item.MouseEnter += (_, _) => item.BackColor = Theme.SurfaceHover;
        item.MouseLeave += (_, _) => item.BackColor = Theme.Surface;
        return item;
    }

    /// <summary>
    /// Asks /auth/links which external accounts are linked and shows only the
    /// missing ones. Any failure hides both link items; logout stays usable.
    /// </summary>
    private async Task RefreshLinkMenuItemsAsync()
    {
        string nickname = (_settings.Nickname ?? string.Empty).Trim();
        if (nickname.Length == 0)
            nickname = _nickBox.Text.Trim();

        try
        {
            string hwid = await Task.Run(AuthService.GetHWID);
            LinksResult links = await AuthService.GetLinksAsync(nickname, hwid);

            if (IsDisposed)
                return;

            bool ok = links.Success;
            if (_linkTelegramItem != null)
                _linkTelegramItem.Visible = ok && !links.TgLinked;
            if (_linkDiscordItem != null)
                _linkDiscordItem.Visible = ok && !links.DsLinked;
        }
        catch (Exception ex)
        {
            AppLog.Error("Profile links lookup", ex);
            if (_linkTelegramItem != null)
                _linkTelegramItem.Visible = false;
            if (_linkDiscordItem != null)
                _linkDiscordItem.Visible = false;
        }
    }

    private void ShowLinkInstructions(LinkAccountKind kind)
    {
        string title;
        string text;

        if (kind == LinkAccountKind.Telegram)
        {
            title = "Привязка Telegram";
            text =
                $"Откройте бота в Telegram, нажмите «Запустить», затем напишите администратору {AuthLinks.AdminContact} " +
                "в Telegram или Discord: ваш ник в Minecraft и ваш Telegram ID. " +
                "Узнать ID можно у @userinfobot.";
        }
        else
        {
            title = "Привязка Discord";
            text =
                $"Напишите администратору {AuthLinks.AdminContact} в Discord: ваш ник в Minecraft и ваш Discord ID " +
                "(Настройки → Расширенные → Режим разработчика → ПКМ по себе → Копировать ID).";
        }

        using var dialog = new LinkInstructionsDialog(title, text);
        dialog.ShowDialog(this);
    }

    private async void PerformLogout()
    {
        // Revoke the token server-side first; local state is cleared even when
        // the auth worker cannot be reached. The token is never logged.
        string token = SessionManager.LoadSession()?.SessionToken ?? string.Empty;
        if (string.IsNullOrWhiteSpace(token))
            token = _settings.SessionToken;

        if (!string.IsNullOrWhiteSpace(token))
            await AuthService.LogoutAsync(token);

        SessionManager.ClearSession();

        if (IsDisposed)
            return;

        ApplyAuthState(false, clearNickname: true);
        SetStatus("Вы вышли из аккаунта", Theme.Muted);
    }

    private void PopulateBuilds()
    {
        if (_config == null || _config.Builds.Count == 0)
        {
            SetStatus("В конфиге нет сборок", Theme.Danger);
            return;
        }

        // Re-check every build against the local instance folders.
        _statuses = _statusService.RefreshStatuses(_config.Builds);

        List<BuildInfo> visibleBuilds = GetVisibleBuilds();

        var items = visibleBuilds
            .Select(build =>
            {
                BuildStatus status = _statuses.TryGetValue(build.Id, out BuildStatus value)
                    ? value
                    : BuildStatus.NotInstalled;

                // The status is rendered in the right zone of the row, not in the text.
                return new BuildListItem
                {
                    BuildId = build.Id,
                    Status = status,
                    Build = build
                };
            })
            .ToList();

        _suppressBuildEvents = true;
        _buildsBox.SetItems(
            items,
            _settings.SelectedBuildId,
            item => (item as BuildListItem)?.BuildId);

        if (_buildsBox.SelectedItem is BuildListItem selected)
        {
            _selectedBuild = selected.Build;
            _selectedStatus = selected.Status;
            _settings.SelectedBuildId = selected.BuildId;
        }
        else
        {
            _selectedBuild = visibleBuilds.Count > 0 ? visibleBuilds[0] : _config.Builds[0];
            _selectedStatus = BuildStatus.NotInstalled;
        }

        _suppressBuildEvents = false;

        UpdatePlayButtonForSelectedBuild();
    }

    // ---------------------------------------------------------- secret builds

    /// <summary>
    /// Builds shown in the dropdown. Secret builds stay hidden unless the user
    /// revealed them for this session (Ctrl+Shift+S) or manually selected one via
    /// <c>selectedBuildId</c> in user_settings.json — the manually chosen build is
    /// always kept visible so friends can still play it.
    /// </summary>
    private List<BuildInfo> GetVisibleBuilds()
    {
        if (_config == null)
            return new List<BuildInfo>();

        return _config.Builds
            .Where(build =>
                !build.IsSecret ||
                _showSecretBuilds ||
                string.Equals(
                    build.Id,
                    _settings.SelectedBuildId,
                    StringComparison.OrdinalIgnoreCase))
            .ToList();
    }

    /// <summary>Ctrl+Shift+S on the builds dropdown reveals secret builds for this session.</summary>
    private void MainForm_KeyDown(object? sender, KeyEventArgs e)
    {
        if (!e.Control || !e.Shift || e.KeyCode != Keys.S || !_buildsBox.Focused)
            return;

        e.Handled = true;
        e.SuppressKeyPress = true;
        RevealSecretBuilds();
    }

    /// <summary>
    /// Rebuilds the dropdown with secret builds included and shows the reveal
    /// toast. The flag lives only in memory, so a restart hides them again.
    /// </summary>
    private void RevealSecretBuilds()
    {
        if (_busy || _config == null)
            return;

        _showSecretBuilds = true;
        PopulateBuilds();
        ShowSecretToast("Секретные сборки раскрыты на эту сессию");
    }

    private void ShowSecretToast(string text)
    {
        if (_secretToastLabel == null)
            return;

        _secretToastLabel.Text = text;
        PositionSecretToast();
        _secretToastLabel.Visible = true;
        _secretToastLabel.BringToFront();

        _secretToastTimer?.Stop();
        _secretToastTimer?.Start();
    }

    private void HideSecretToast()
    {
        _secretToastTimer?.Stop();

        if (_secretToastLabel != null)
            _secretToastLabel.Visible = false;
    }

    private void PositionSecretToast()
    {
        if (_secretToastLabel == null || _secretToastLabel.Parent is not Control host)
            return;

        _secretToastLabel.Left = Math.Max(0, (host.ClientSize.Width - _secretToastLabel.Width) / 2);
        _secretToastLabel.Top = Math.Max(0, host.ClientSize.Height - _secretToastLabel.Height - 96);
    }

    /// <summary>
    /// Listens for a secret code typed anywhere on the main window. The buffer keeps
    /// the last N characters (N = longest configured code) so codes work without a
    /// dedicated input field and even if extra characters were typed first.
    /// </summary>
    private void MainForm_KeyPress(object? sender, KeyPressEventArgs e)
    {
        if (_config == null || _config.SecretBuilds.Count == 0)
            return;

        // Enter, Backspace and Escape reset the attempt.
        if (e.KeyChar is '\r' or '\n' or '\b' or '\u001b')
        {
            _codeBuffer = string.Empty;
            return;
        }

        if (!char.IsLetterOrDigit(e.KeyChar))
            return;

        _codeBuffer += char.ToUpperInvariant(e.KeyChar);

        int maxLength = _config.SecretBuilds.Max(secret => secret.Code.Length);
        if (maxLength <= 0)
        {
            _codeBuffer = string.Empty;
            return;
        }

        if (_codeBuffer.Length > maxLength)
            _codeBuffer = _codeBuffer[^maxLength..];

        foreach (var secret in _config.SecretBuilds)
        {
            if (!_codeBuffer.Equals(secret.Code, StringComparison.OrdinalIgnoreCase))
                continue;

            _codeBuffer = string.Empty;
            ActivateSecretBuild(secret.Build);
            break;
        }
    }

    /// <summary>
    /// Adds the secret build to the dropdown (if it is not there yet), selects it and
    /// persists the choice through the normal autosave path.
    /// </summary>
    private void ActivateSecretBuild(BuildInfo secretBuild)
    {
        if (_config == null || _busy)
            return;

        if (!_config.Builds.Any(build =>
                string.Equals(build.Id, secretBuild.Id, StringComparison.OrdinalIgnoreCase)))
        {
            _config.Builds.Add(secretBuild);
        }

        _statuses = _statusService.RefreshStatuses(_config.Builds);

        var items = GetVisibleBuilds()
            .Select(build =>
            {
                BuildStatus status = _statuses.TryGetValue(build.Id, out BuildStatus value)
                    ? value
                    : BuildStatus.NotInstalled;

                return new BuildListItem
                {
                    BuildId = build.Id,
                    Status = status,
                    Build = build
                };
            })
            .ToList();

        _suppressBuildEvents = true;
        _buildsBox.SetItems(items, secretBuild.Id, item => (item as BuildListItem)?.BuildId);

        if (_buildsBox.SelectedItem is BuildListItem selected)
        {
            _selectedBuild = selected.Build;
            _selectedStatus = selected.Status;
            _settings.SelectedBuildId = selected.BuildId;
            _session.Save();
        }

        _suppressBuildEvents = false;

        UpdatePlayButtonForSelectedBuild();
        SetStatus($"Секретная сборка «{secretBuild.Name}» активирована", Theme.Success);
    }

    /// <summary>
    /// Applies the selected build status to the main action button:
    /// ИГРАТЬ (accent) / ОБНОВИТЬ (amber) / УСТАНОВИТЬ (green).
    /// </summary>
    private void UpdatePlayButtonForSelectedBuild()
    {
        switch (_selectedStatus)
        {
            case BuildStatus.UpToDate:
                _playButton.Text = "ИГРАТЬ";
                _playButton.NormalBackColor = Theme.Accent;
                _playButton.HoverBackColor = Theme.AccentHover;
                _playButton.PressedBackColor = Theme.AccentPressed;
                break;

            case BuildStatus.UpdateAvailable:
                _playButton.Text = "ОБНОВИТЬ";
                _playButton.NormalBackColor = Color.FromArgb(212, 160, 23);   // #D4A017
                _playButton.HoverBackColor = Color.FromArgb(228, 178, 45);
                _playButton.PressedBackColor = Color.FromArgb(180, 134, 12);
                break;

            default:
                _playButton.Text = "УСТАНОВИТЬ";
                _playButton.NormalBackColor = Color.FromArgb(46, 125, 50);    // #2E7D32
                _playButton.HoverBackColor = Color.FromArgb(58, 150, 62);
                _playButton.PressedBackColor = Color.FromArgb(36, 99, 40);
                break;
        }

        _playButton.Invalidate();
    }

    private void SetStatus(string text, Color color)
    {
        _statusLabel.Text = text;
        _statusLabel.ForeColor = color;
    }

    private void SetControlsEnabled(bool enabled)
    {
        _nickBox.Enabled = enabled;
        // Game actions stay locked while the user is not authorized.
        _buildsBox.Enabled = enabled && _authorized;
        _settingsButton.Enabled = enabled;
        _playButton.Enabled =
            enabled &&
            !_busy &&
            _gameProcess == null &&
            _authorized &&
            _authStatusGreen &&
            _nicknameValid;
    }

    /// <summary>
    /// Opens the official website in the system default browser (never in an
    /// embedded WebView). Repeated clicks are ignored for one second.
    /// </summary>
    private void WebsiteButton_Click(object? sender, EventArgs e)
    {
        if ((DateTime.Now - _lastWebsiteClick).TotalMilliseconds < 1000)
            return;

        _lastWebsiteClick = DateTime.Now;

        string url = _config?.WebsiteUrl ?? DefaultWebsiteUrl;
        if (string.IsNullOrWhiteSpace(url))
            url = DefaultWebsiteUrl;

        try
        {
            var psi = new System.Diagnostics.ProcessStartInfo
            {
                FileName = url,
                UseShellExecute = true
            };
            System.Diagnostics.Process.Start(psi);
        }
        catch (System.ComponentModel.Win32Exception)
        {
            MessageBox.Show(
                "Не удалось открыть ссылку. Убедитесь, что в системе назначен браузер по умолчанию.",
                "Ошибка",
                MessageBoxButtons.OK,
                MessageBoxIcon.Warning);
        }
    }

    private async void PlayButton_Click(object? sender, EventArgs e) =>
        await HandlePrimaryActionAsync();

    private async Task HandlePrimaryActionAsync()
    {
        if (!_authorized)
        {
            SetStatus("Сначала авторизуйтесь через Telegram или Discord", Theme.Warning);
            return;
        }

        if (!_authStatusGreen || !_nicknameValid)
        {
            SetStatus(
                "Войдите под привязанным никнеймом, чтобы играть на сервере",
                Theme.Danger);
            _nickBox.InnerTextBox.Focus();
            return;
        }

        if (_selectedStatus == BuildStatus.UpToDate)
            await StartGameAsync();
        else
            await InstallOrUpdateAsync();
    }

    /// <summary>
    /// Downloads/updates the selected build, then refreshes statuses and restores the
    /// main button to its status-aware state.
    /// </summary>
    private async Task InstallOrUpdateAsync()
    {
        if (_busy || _gameProcess != null)
            return;

        if (_config == null || _config.Builds.Count == 0)
        {
            SetStatus("Список сборок не загружен", Theme.Danger);
            return;
        }

        _busy = true;
        SetControlsEnabled(false);
        _playButton.Text = "ОБНОВЛЕНИЕ...";
        _progressBar.Value = 0;
        SetStatus("Подготовка к обновлению...", Theme.Muted);

        var progress = new Progress<LaunchProgress>(update =>
        {
            if (IsDisposed)
                return;

            _progressBar.Value = update.Percent;
            SetStatus(update.Status, Theme.Muted);
        });

        try
        {
            await _launcherService.UpdateBuildAsync(
                _config,
                _selectedBuild,
                _settings,
                progress,
                _lifetimeCts.Token);

            if (IsDisposed)
                return;

            // Re-check statuses and rebuild the dropdown/button state.
            PopulateBuilds();
            _progressBar.Value = 100;
            SetStatus("Сборка готова к запуску", Theme.Success);
        }
        catch (OperationCanceledException) when (_lifetimeCts.IsCancellationRequested)
        {
            // The launcher is closing; no error dialog is needed.
        }
        catch (Exception ex)
        {
            AppLog.Error("Build update", ex);

            if (!IsDisposed)
            {
                SetStatus("Ошибка обновления", Theme.Danger);
                ShowError(
                    "Не удалось обновить сборку",
                    BuildUserMessage(ex),
                    BuildFullDetails(ex),
                    null);
            }
        }
        finally
        {
            if (!IsDisposed)
            {
                _busy = false;
                SetControlsEnabled(true);
                UpdatePlayButtonForSelectedBuild();
            }
        }
    }

    private async void NickBox_KeyDown(object? sender, KeyEventArgs e)
    {
        if (e.KeyCode != Keys.Enter)
            return;

        e.SuppressKeyPress = true;
        e.Handled = true;

        if (!_busy && _gameProcess == null)
            await HandlePrimaryActionAsync();
    }

    private async Task StartGameAsync()
    {
        if (_busy)
            return;

        if (_gameProcess != null)
        {
            SetStatus("Minecraft уже запущен", Theme.Muted);
            return;
        }

        if (_config == null || _config.Builds.Count == 0)
        {
            SetStatus("Список сборок не загружен", Theme.Danger);
            return;
        }

        string nickname = _nickBox.Text.Trim();
        if (!NicknameRegex.IsMatch(nickname))
        {
            SetStatus("Никнейм: 3–16 символов (A-Z, 0-9, _)", Theme.Danger);
            _nickBox.InnerTextBox.Focus();
            return;
        }

        // Server-side session check before every launch: a token revoked by a
        // newer login or bound to another device forces re-login. A temporary
        // auth-server/network failure must not block the launch.
        SessionData? authSession = SessionManager.LoadSession();
        if (authSession != null)
        {
            string deviceHwid = !string.IsNullOrWhiteSpace(authSession.HWID)
                ? authSession.HWID
                : (_settings.Hwid ?? string.Empty);
            if (string.IsNullOrWhiteSpace(deviceHwid))
                deviceHwid = await Task.Run(AuthService.GetHWID);

            SessionValidationResult validation =
                await AuthService.ValidateSessionAsync(authSession.SessionToken, deviceHwid);

            if (IsDisposed)
                return;

            if (validation.Status == SessionValidationStatus.Invalid)
            {
                SessionManager.ClearSession();
                ApplyAuthState(false, clearNickname: true);
                SetStatus("Сессия недействительна — войдите заново", Theme.Danger);
                return;
            }

            if (validation.Status == SessionValidationStatus.Valid &&
                !string.IsNullOrWhiteSpace(validation.Nickname))
            {
                _authMcNickname = validation.Nickname.Trim();
            }
        }

        _settings.Nickname = nickname;

        // Apply default_jvm_args from the server only when the preset version grew.
        bool presetApplied = SettingsService.ApplyJvmPresetIfNeeded(_config, _settings);

        _session.Save();

        if (presetApplied)
        {
            SetStatus("Аргументы обновлены по пресету сервера", Theme.Muted);
        }

        _busy = true;
        SetControlsEnabled(false);
        _playButton.Text = "ЗАПУСК...";
        _progressBar.Value = 0;
        SetStatus("Подготовка...", Theme.Muted);

        var progress = new Progress<LaunchProgress>(update =>
        {
            if (IsDisposed)
                return;

            _progressBar.Value = update.Percent;
            SetStatus(update.Status, Theme.Muted);
        });

        try
        {
            LaunchResult? result = await _launcherService.LaunchAsync(
                _config,
                _selectedBuild,
                _settings,
                progress,
                _lifetimeCts.Token);

            if (result is null)
            {
                // Low-RAM confirmation was declined by the user.
                if (!IsDisposed)
                    SetStatus("Запуск отменён", Theme.Muted);
                return;
            }

            _busy = false;
            AttachGameProcess(result);

            SetControlsEnabled(true);
            _playButton.Enabled = false;
            _playButton.Text = "ИГРА ИДЁТ";
            _progressBar.Value = 100;
            SetStatus($"Minecraft запущен · {Path.GetFileName(result.JavaPath)}", Theme.Success);
        }
        catch (OperationCanceledException) when (_lifetimeCts.IsCancellationRequested)
        {
            // The launcher is closing; no error dialog is needed.
        }
        catch (Exception ex)
        {
            AppLog.Error("Launch", ex);

            if (!IsDisposed)
            {
                SetStatus("Ошибка запуска", Theme.Danger);
                ShowError(
                    "Не удалось запустить Minecraft",
                    BuildUserMessage(ex),
                    BuildFullDetails(ex),
                    null);
            }
        }
        finally
        {
            if (!IsDisposed && _gameProcess == null)
            {
                _busy = false;
                SetControlsEnabled(true);
                UpdatePlayButtonForSelectedBuild();
            }
        }
    }

    private void AttachGameProcess(LaunchResult result)
    {
        Process process = result.Process;
        _gameProcess = process;

        process.Exited += (_, _) =>
        {
            if (IsDisposed || !IsHandleCreated)
                return;

            TryBeginInvoke(() =>
            {
                if (ReferenceEquals(_gameProcess, process))
                    OnGameExited(result, GetExitCode(process));
            });
        };

        if (process.HasExited)
        {
            TryBeginInvoke(() =>
            {
                if (ReferenceEquals(_gameProcess, process))
                    OnGameExited(result, GetExitCode(process));
            });
        }
    }

    private void TryBeginInvoke(Action action)
    {
        try
        {
            BeginInvoke(action);
        }
        catch (InvalidOperationException)
        {
            // The window handle is already gone.
        }
    }

    private static int GetExitCode(Process process)
    {
        try
        {
            return process.ExitCode;
        }
        catch
        {
            return -1;
        }
    }

    private void OnGameExited(LaunchResult result, int exitCode)
    {
        if (IsDisposed)
            return;

        _gameProcess = null;
        _busy = false;

        SetControlsEnabled(true);
        UpdatePlayEnabled();
        UpdatePlayButtonForSelectedBuild();
        _progressBar.Value = 100;

        if (exitCode == 0)
        {
            SetStatus("Игра завершена", Theme.Muted);
            return;
        }

        SetStatus($"Игра завершилась с ошибкой (код {exitCode})", Theme.Danger);
        ShowError(
            "Minecraft завершился с ошибкой",
            $"Процесс завершился с кодом {exitCode}.\n\nЛог игры:\n{result.LogPath}",
            null,
            result.LogPath);
    }

    private void OpenSettings()
    {
        if (_busy || _gameProcess != null || _config == null)
            return;

        try
        {
            using var form = new SettingsForm(_config, _session, _isFirstLaunch);
            form.ShowDialog(this);

            // The user logged out from the settings window: revert the main
            // window to the unauthorized state (game actions locked).
            if (form.LogoutRequested && !IsDisposed)
            {
                ApplyAuthState(false, clearNickname: true);
                SetStatus("Вы вышли из аккаунта", Theme.Muted);
            }
        }
        catch (Exception ex)
        {
            AppLog.Error("Open settings", ex);
            SetStatus("Не удалось открыть настройки", Theme.Danger);
        }
    }

    private void ShowError(
        string title,
        string userMessage,
        string? fullDetails,
        string? logPath)
    {
        if (IsDisposed || !IsHandleCreated)
            return;

        using var form = new ErrorForm(title, userMessage, fullDetails, logPath);
        form.ShowDialog(this);
    }

    private static string BuildUserMessage(Exception exception)
    {
        var builder = new StringBuilder();

        for (Exception? current = exception; current != null; current = current.InnerException)
        {
            if (builder.Length > 0)
                builder.AppendLine();

            builder.AppendLine(current.Message);
        }

        return builder.ToString().TrimEnd();
    }

    private static string BuildFullDetails(Exception exception)
    {
        var builder = new StringBuilder();

        for (Exception? current = exception; current != null; current = current.InnerException)
        {
            if (builder.Length > 0)
                builder.AppendLine(new('-', 60));

            builder.AppendLine("Тип: " + current.GetType().FullName);
            builder.AppendLine("Сообщение: " + current.Message);

            if (!string.IsNullOrEmpty(current.StackTrace))
            {
                builder.AppendLine("Трассировка стека:");
                builder.AppendLine(current.StackTrace);
            }
        }

        builder.AppendLine();
        builder.AppendLine(new('-', 60));
        builder.Append("Лог лаунчера: ");
        builder.AppendLine(LauncherPaths.LauncherLogFile);
        return builder.ToString();
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        // Closing must never crash the launcher: a settings flush or a resource
        // disposal during shutdown may fail (locked file, deleted folder, a
        // cancelled token already disposed). Log it and close anyway.
        try
        {
            // Force focus away from any active control (like the nickname
            // TextBox) before the form starts disposing its children. A control
            // that is mid-disposal throws NullReferenceException when its Text
            // is read. Defensive inner try: a validation hiccup must never skip
            // the settings save below.
            try
            {
                this.ActiveControl = null;
                this.Validate();
            }
            catch (Exception ex)
            {
                AppLog.Error("Ошибка при снятии фокуса перед закрытием формы", ex);
            }

            _lifetimeCts.Cancel();

            // Null-safe nickname read: the TextBox may already be partially
            // disposed when the user closes the window while it has focus.
            // Isolated so a failed read can never skip the settings flush.
            try
            {
                if (_nickBox is not null && !_nickBox.IsDisposed)
                {
                    string currentNickname = _nickBox.Text;

                    string safeNickname = string.IsNullOrWhiteSpace(currentNickname)
                        ? "Player"
                        : currentNickname.Trim();

                    _settings.Nickname = safeNickname;
                }
            }
            catch (Exception ex)
            {
                AppLog.Error("Ошибка при чтении никнейма перед закрытием формы", ex);
            }

            // Flush the debounced autosave so no nickname change is lost.
            _session.Save();

            base.OnFormClosing(e);
        }
        catch (Exception ex)
        {
            // Log silently: showing a MessageBox while the window is closing
            // would block the exit and look like a second crash.
            AppLog.Error("Ошибка при закрытии формы", ex);
        }
        finally
        {
            // The launcher must be able to exit even if cleanup failed.
            e.Cancel = false;
        }
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            try
            {
                SessionManager.AuthChanged -= SessionManager_AuthChanged;
                _session.Dispose();
                _lifetimeCts.Dispose();
                _toolTip.Dispose();
                _profileMenu?.Dispose();
                _secretToastTimer?.Dispose();
            }
            catch (Exception ex)
            {
                // Same rule as OnFormClosing: log, never show a crash dialog.
                AppLog.Error("Ошибка при освобождении ресурсов формы", ex);
            }
        }

        try
        {
            base.Dispose(disposing);
        }
        catch (Exception ex)
        {
            AppLog.Error("Ошибка при освобождении ресурсов формы", ex);
        }
    }
}
