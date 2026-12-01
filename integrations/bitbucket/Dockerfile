# The Bitbucket pipe: node and npx, and the script that runs nulladrift check in the clone.
FROM node:22-alpine
COPY pipe.sh /pipe.sh
RUN chmod +x /pipe.sh
ENTRYPOINT ["/pipe.sh"]
