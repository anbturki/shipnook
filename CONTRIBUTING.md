# Contributing

The project is provided as is: issues and pull requests are welcome, and none is promised an answer.

1. Report a vulnerability as described in [SECURITY.md](SECURITY.md), not as an issue.
2. Keep a pull request small and focused on one thing.
3. Run the checks in the [README](README.md#development) first.

## Releases

One tag versions the client package and the container image. Maintainers release from a clean `main`:

```sh
cd client
bun run version:bump prerelease
version="v$(jq -r .version package.json)"
git commit -am "Release $version"
git tag "$version"
git push origin main "$version"
```

A pre-release is published under the `next` tag.

Contributions are licensed under the Apache License 2.0, the same licence as this repository.
