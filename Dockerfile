FROM python:3.12-slim
WORKDIR /app
COPY serve.py sms_proxy.py index.html style.css shared.js activity.js inbox.js ./
USER 65534:65534
EXPOSE 8080
CMD ["python", "-B", "-u", "serve.py", "--container", "--port", "8080"]
