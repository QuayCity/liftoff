import pkg from '../../package.json' with { type: 'json' }

/** This LiftOff's version. `node scripts/set-version.mjs` sets it; the release workflow checks it against the tag. */
export const VERSION: string = pkg.version

const release = `https://github.com/QuayCity/liftoff/releases/download/v${VERSION}`

/**
 * How a pipeline installs the CLI: the version that wrote the pipeline, checked against the release's
 * checksums (without sudo where there is none: containers run as root). A published release cannot be changed, so tomorrow's run installs the same program.
 */
export const DEFAULT_INSTALL = `(cd "$(mktemp -d)" && curl -fsSLO ${release}/liftoff-linux-x64 && curl -fsSLO ${release}/SHA256SUMS && sha256sum --check --ignore-missing SHA256SUMS && $(command -v sudo) install -m 755 liftoff-linux-x64 /usr/local/bin/liftoff)`
