# Security Policy

## Supported versions

The latest release of each package is supported. Security fixes are published as
a new release of that package; there are no long-term support branches, so please
upgrade to the latest release before reporting.

## Reporting a vulnerability

Please report suspected vulnerabilities privately via
[GitHub Security Advisories](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability):
open the affected repository's **Security** tab and choose **Report a vulnerability**.
Do not open a public issue for an undisclosed vulnerability.

Include, where possible:

- the affected package and version(s), plus your Node version and package manager,
- a minimal reproduction,
- the impact you believe it has.

You can expect an initial response within 7 days.

## Scope

Reports about the code published in `camcima` repositories are in scope. Behavior
that is documented as intentional, or data an application supplies and the library
emits as written, is generally not a vulnerability on its own; if in doubt, report
it and we will triage.

## Supply chain

Repositories use automated dependency and code scanning (such as OSV-Scanner and
CodeQL) in CI; see each repository's workflows for what runs. Advisories that affect
only development tooling generally do not affect consumers, because that tooling is
not part of the published packages; we still triage them, since build and release
tooling can influence what gets published.
