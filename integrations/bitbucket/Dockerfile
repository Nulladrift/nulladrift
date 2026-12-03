# The Bitbucket pipe: nulladrift, installed when the image is built so that nothing in the
# repository being audited can choose it, and the script that runs it in the clone. The image's
# tag is the nulladrift release: build it with --build-arg VERSION=<release> and tag it the same.
FROM node:25-alpine@sha256:bdf2cca6fe3dabd014ea60163eca3f0f7015fbd5c7ee1b0e9ccb4ced6eb02ef4
ARG VERSION=0.20.1
RUN npm install --global "nulladrift@${VERSION}" --registry=https://registry.npmjs.org/ \
      --ignore-scripts --no-audit --no-fund --no-update-notifier \
 && test "$(/usr/local/bin/nulladrift --version)" = "${VERSION}" \
 && npm cache clean --force
COPY pipe.sh /pipe.sh
RUN chmod +x /pipe.sh
ENTRYPOINT ["/pipe.sh"]
