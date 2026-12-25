# syntax=docker/dockerfile:1
FROM docker.io/library/python:3.12.12-slim-bookworm@sha256:593bd06efe90efa80dc4eee3948be7c0fde4134606dd40d8dd8dbcade98e669c

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1
WORKDIR /app
COPY ops/weights/research-intake/requirements-evidence.txt ./requirements-evidence.txt
RUN --mount=type=secret,id=proxy_ca,target=/tmp/proxy-ca,required=false \
    if [ -s /tmp/proxy-ca ]; then PIP_CERT=/tmp/proxy-ca pip install --no-cache-dir --requirement requirements-evidence.txt; \
    else pip install --no-cache-dir --requirement requirements-evidence.txt; fi \
    && mkdir -p /var/lib/weight-research /var/lib/weight-research-tombstones /var/lib/weight-research-control /var/lib/weight-research-private \
    && chown -R 10001:10001 /var/lib/weight-research /var/lib/weight-research-tombstones /var/lib/weight-research-control /var/lib/weight-research-private
COPY ops/weights/research-intake/app.py ops/weights/research-intake/admission.py ops/weights/research-intake/evidence.py ops/weights/research-intake/lifecycle.py ops/weights/research-intake/research-catalog.json ./
RUN chmod 0644 /app/app.py /app/admission.py /app/evidence.py /app/lifecycle.py /app/research-catalog.json /app/requirements-evidence.txt
USER 10001:10001
EXPOSE 8767
CMD ["python", "app.py"]
