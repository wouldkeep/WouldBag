# Local review boundary

This source release is designed for isolated local evaluation, not for production data or network deployment.

- Start from a fresh checkout. Do not point any component at an existing profile, backup, credential store or workspace. Use disposable synthetic inputs and an isolated browser profile.
- Use the loopback launcher. Do not proxy the service, run it as an administrator, enter API keys, enable integrations or register real devices. First initialization is local; use a trusted, single-user machine.
- Setup downloads only the pinned dependencies unless an offline cache is supplied. The launcher checks the dependency tree before serving. The loopback launcher scopes browser connections to the current origin. Creating worker access does not enable a provider or change its budget. Access files are secrets; do not generate them during evaluation. Local checks are integrity controls, not proof of provenance or approval to release.
- Do not post logs, personal paths, identifiers, attachments, database files, model settings or credentials. Report unexpected behavior directly to the repository owner with a synthetic reproduction and the affected revision.
- The [MIT license](LICENSE) applies to the project sources. Review [third-party notices](THIRD_PARTY.md) and deployment settings separately before assembling an installer or serving a build.
