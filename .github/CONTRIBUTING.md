# Contributing to Auto Tournament

The full guide is in the docs:
[Development → Contributing](https://docs.autotournament.gg/developer/contributing).

Contributions are accepted under the project's [PolyForm Noncommercial License](../LICENSE).

## Contributor License Agreement

Before your first pull request can be merged, you sign the [CLA](../CLA.md) by
commenting on the pull request as the CLA bot asks. Signing gives the copyright
in your contribution to the maintainer, so the project can be offered under both
the non-commercial licence and commercial licences. You're still credited as the
author.

## Running it locally

```bash
git clone https://github.com/YOUR_USERNAME/auto-tournament.git
cd auto-tournament
yarn install

yarn db               # starts PostgreSQL in Docker
cp example.env .env   # the API reads .env on startup; the DB_* defaults match `yarn db`

yarn dev              # API and client together
```

## Pull requests

Every pull request is read line by line. Before you open one:

- Keep it to one fix or feature: under ~10 files and a few hundred changed
  lines. [CONTRIBUTING.md](../CONTRIBUTING.md) has the details and the checks
  to run.
- Run it yourself, and say in the PR what you ran and what you saw.
- If an AI tool wrote any of it, say which one, and read and understand every
  line before you open the PR.
- Leave the UI and the docs alone unless you've asked first: the maintainer
  does those.
- Follow the existing code style, and write commit messages that say what
  changed and why.

## Releases

Releases are cut with the **Release** workflow or `scripts/release.sh`. Release notes go in the GitHub release; the [docs changelog](https://docs.autotournament.gg/reference/changelog/platform) is generated from them, and [CHANGELOG.md](../CHANGELOG.md) only links there.

## Translations

[TRANSLATING.md](../TRANSLATING.md) has the steps. The longer version is
[i18n and translation](https://docs.autotournament.gg/developer/translating).

## Reporting bugs

[Open an issue](https://github.com/Auto-Tournament/auto-tournament/issues/new/choose)
with what happened, how to reproduce it, what you expected, and your setup (OS,
Docker version, Auto Tournament version).

If you need several players to test something, or want feedback on a change,
use the **Community Request** issue template. People who help with those get
credited.

## Questions

Ask in [GitHub Discussions](https://github.com/Auto-Tournament/auto-tournament/discussions)
or on [Discord](https://discord.gg/n7gHYau7aW).

## Code of conduct

Be respectful. The details are in [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
