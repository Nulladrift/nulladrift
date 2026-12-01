#!/bin/sh
# Runs nulladrift check in the repository Bitbucket mounted for the pipe.
#
# Variables: VERSION (the nulladrift release, default the pipe's), ARGS (more arguments for
# check), JUNIT ("true" writes test-results/nulladrift.xml, which Bitbucket shows in the Tests
# tab). With NULLADRIFT_BITBUCKET_TOKEN passed in, ARGS="--comment" comments on the pull request.
set -u
cd "${BITBUCKET_CLONE_DIR:-.}" || exit 2
VERSION="${VERSION:-0.19.0}"
ARGS="${ARGS:-}"
if [ "${JUNIT:-false}" = "true" ]; then
  mkdir -p test-results
  # shellcheck disable=SC2086
  npx -y "nulladrift@${VERSION}" check --junit ${ARGS} > test-results/nulladrift.xml
else
  # shellcheck disable=SC2086
  npx -y "nulladrift@${VERSION}" check ${ARGS}
fi
