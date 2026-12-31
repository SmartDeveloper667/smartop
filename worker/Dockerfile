FROM python:3.11-slim

WORKDIR /worker
COPY worker.py /worker/worker.py

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    WORKER_WORKSPACE_ROOT=/var/lib/smart-vps/workspaces

CMD ["python3", "-u", "/worker/worker.py"]
