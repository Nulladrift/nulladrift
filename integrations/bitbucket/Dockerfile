# The Bitbucket pipe: nulladrift, installed when the image is built so that nothing in the
# repository being audited can choose it, and the script that runs it in the clone. The image's
# tag is the nulladrift release: build it with --build-arg VERSION=<release> and tag it the same.
FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a
ARG VERSION=0.22.0
RUN npm install --global "nulladrift@${VERSION}" --registry=https://registry.npmjs.org/ \
      --ignore-scripts --no-audit --no-fund --no-update-notifier \
 && test "$(/usr/local/bin/nulladrift --version)" = "${VERSION}" \
 && npm cache clean --force
COPY pipe.sh /pipe.sh
RUN chmod +x /pipe.sh
ENTRYPOINT ["/pipe.sh"]
