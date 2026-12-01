# CI integrations

Packaged ways to run `nulladrift check` in each CI, beside the GitHub Action at the repository's
root (`action.yml`, on the GitHub Marketplace). Each one is a thin wrapper around
`npx nulladrift@<version> check`, pinned to an exact release, and each needs **nulladrift 0.19.0
or later**, the first release with `--junit` and `--code-quality`.

| Folder | What it is | Shows findings in | Published as |
|---|---|---|---|
| `gitlab/` | CI/CD component (`templates/check.yml`) | The merge request's Code Quality widget, and test summary with `junit: true` | A GitLab project in the CI/CD Catalog |
| `circleci/` | Orb (`orb.yml`, unpacked) | The job's Tests tab | `nulladrift/nulladrift` in the orb registry |
| `bitbucket/` | Pipe (`pipe.yml`, `Dockerfile`, `pipe.sh`) | The Tests tab with `JUNIT: "true"` | A Docker image, `nulladrift/nulladrift-pipe` |
| `azure/` | Pipelines task in a Marketplace extension | The run's Tests tab, and a failed step on drift | A Visual Studio Marketplace extension |
| `buildkite/` | Plugin (`plugin.yml`, `hooks/command`) | An annotation on the build; a JUnit artifact with `junit: true` | Its own repository, `nulladrift-buildkite-plugin` |

## What was checked here

- Both shell scripts pass shellcheck, every YAML file parses, and both JSON files parse.
- Each one was run against a project whose `mcp.lock` pins `server-memory@2.1.0` while its config
  asks for 2.2.2, with the platform's environment simulated and a build carrying `--junit`. Each
  exited 1 and put the JUnit report where its platform reads it:
  - the Azure task printed `##vso[results.publish type=JUnit;...]` and `task.complete result=Failed`;
  - the Buildkite hook uploaded the artifact and annotated the build as an error;
  - the CircleCI steps stored the results before the step that fails the job.
- The Bitbucket pipe's image was built and run with the project copied in. It fetched nulladrift
  from npm and exited 1.
- **Not yet run on the platforms themselves.** Each is to be run once on its real CI before it is
  published.

## Publishing (needs an account on each platform)

- **GitLab:** a project, for example `<group>/nulladrift`, holding `templates/check.yml` and a
  README. Mark it as a CI/CD Catalog resource, and create a release tagged `0.19.0`.
- **CircleCI:** `circleci namespace create nulladrift`, `circleci orb create nulladrift/nulladrift`,
  then `circleci orb publish orb.yml nulladrift/nulladrift@0.19.0`.
- **Bitbucket:** `docker build -t nulladrift/nulladrift-pipe:0.19.0 bitbucket/`, then push it to
  Docker Hub. Pipelines use it as `pipe: docker://nulladrift/nulladrift-pipe:0.19.0`.
- **Azure Pipelines:** create a Marketplace publisher `nulladrift`, then
  `npx tfx-cli extension create --manifest-globs vss-extension.json` in `azure/` and upload it.
- **Buildkite:** push `buildkite/` as the root of a repository named `nulladrift-buildkite-plugin`
  and tag `v0.19.0`. Pipelines use it as `Nulladrift/nulladrift#v0.19.0`.
