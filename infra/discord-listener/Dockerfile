FROM python:3.11-slim
WORKDIR /app
# Unbuffered stdout: без этого print() копится в буфере и логи Space пустые.
ENV PYTHONUNBUFFERED=1
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY . .
# Hugging Face Docker Spaces требуют, чтобы приложение слушало этот порт
# (app.py поднимает здесь health-endpoint, иначе Space уходит в Runtime error).
EXPOSE 7860
CMD ["python", "app.py"]
