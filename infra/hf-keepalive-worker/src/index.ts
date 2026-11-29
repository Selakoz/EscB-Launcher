/**
 * Cloudflare Worker-keepalive для Hugging Face Space.
 * Пингует Space каждые 5 минут, чтобы тот не засыпал.
 */

export interface Env {
  HF_SPACE_URL: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    
    if (url.pathname === '/ping') {
      try {
        const response = await fetch(env.HF_SPACE_URL, {
          method: 'GET',
          headers: { 'User-Agent': 'Cloudflare-Keepalive/1.0' },
        });
        return new Response(
          JSON.stringify({
            ok: true,
            status: response.status,
            target: env.HF_SPACE_URL,
            timestamp: new Date().toISOString(),
          }),
          { headers: { 'Content-Type': 'application/json' } }
        );
      } catch (err) {
        return new Response(
          JSON.stringify({ ok: false, error: String(err) }),
          { status: 500, headers: { 'Content-Type': 'application/json' } }
        );
      }
    }

    return new Response(
      `<!DOCTYPE html>
<html><body>
<h2>EscapeBook HF Keepalive Worker</h2>
<p>Target: <code>${env.HF_SPACE_URL}</code></p>
<p>Try <a href="/ping">/ping</a> to trigger a manual ping.</p>
</body></html>`,
      { headers: { 'Content-Type': 'text/html' } }
    );
  },

  async scheduled(event: ScheduledEvent, env: Env): Promise<void> {
    console.log(`[Keepalive] Pinging ${env.HF_SPACE_URL} at ${new Date().toISOString()}`);
    
    try {
      const response = await fetch(env.HF_SPACE_URL, {
        method: 'GET',
        headers: { 'User-Agent': 'Cloudflare-Keepalive/1.0' },
      });
      console.log(`[Keepalive] Response: ${response.status} ${response.statusText}`);
    } catch (err) {
      console.error(`[Keepalive] Error: ${err}`);
    }
  },
};