# The Bitbucket pipe: nulladrift, installed when the image is built so that nothing in the
# repository being audited can choose it, and the script that runs it in the clone. The image's
# tag is the nulladrift release: build it with --build-arg VERSION=<release> and tag it the same.
FROM node:26-alpine@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e
ARG VERSION=0.30.0
RUN npm install --global "nulladrift@${VERSION}" --registry=https://registry.npmjs.org/ \
      --ignore-scripts --no-audit --no-fund --no-update-notifier \
 && test "$(/usr/local/bin/nulladrift --version)" = "${VERSION}" \
 && npm cache clean --force
COPY pipe.sh /pipe.sh
RUN chmod 0755 /pipe.sh
# Not root. nulladrift, and every MCP server it starts, run as the image's `node` user (uid 1000),
# which owns nothing nulladrift was installed into, so a server cannot rewrite the auditor that
# runs after it or anything else in the image.
USER node
ENV HOME=/home/node
ENTRYPOINT ["/pipe.sh"]
