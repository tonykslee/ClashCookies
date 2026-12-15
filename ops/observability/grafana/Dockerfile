FROM docker.io/grafana/grafana:13.4.0@sha256:39ea0b320e028714b493a24fe8b3fc6223bbced72c3af22016fa485e74c0d2f5

ARG VICTORIALOGS_PLUGIN_VERSION=0.35.0
ARG VICTORIALOGS_PLUGIN_SHA256=9b172d73c1df0e5c6b2859244f072315f22a0144f9c41fc2cd3bea4e18b6b44d

USER root
RUN set -eux; \
    plugin_url="https://github.com/VictoriaMetrics/victorialogs-datasource/releases/download/v${VICTORIALOGS_PLUGIN_VERSION}/victoriametrics-logs-datasource-v${VICTORIALOGS_PLUGIN_VERSION}.tar.gz"; \
    curl --fail --silent --show-error --location --output /tmp/victorialogs-datasource.tar.gz "$plugin_url"; \
    echo "${VICTORIALOGS_PLUGIN_SHA256}  /tmp/victorialogs-datasource.tar.gz" | sha256sum -c -; \
    mkdir -p /usr/share/grafana/plugins; \
    tar --extract --gzip --file=/tmp/victorialogs-datasource.tar.gz --directory=/usr/share/grafana/plugins; \
    test -f /usr/share/grafana/plugins/victoriametrics-logs-datasource/plugin.json; \
    chown -R 472:0 /usr/share/grafana/plugins/victoriametrics-logs-datasource; \
    rm -f /tmp/victorialogs-datasource.tar.gz

ENV GF_PATHS_PLUGINS=/usr/share/grafana/plugins
USER 472
