# Remote gateway container CI

The additive `Gateway checks and container` workflow leaves the existing VSIX release workflow unchanged. It checks pull requests, master pushes, supported `v<major>.<minor>.0` tags, and manual runs on those public refs. It does not deploy, modify Kubernetes, or push Git branches/tags. Deployment endpoints, cluster contexts and configuration repositories are operator-managed.

## Build interface

Use Node.js 24.22.3 (24.x) or 26.13.1+ and pnpm 11.28.5. CI pins Node 24.22.3 and reuses the exact reviewed Actions SHAs from the existing release workflow.

```bash
pnpm install --frozen-lockfile
pnpm run test:remote
node --test scripts/ci/gateway.test.mjs
pnpm run build:remote
tar -c apps/gateway/Dockerfile apps/gateway/dist/server.mjs apps/pwa/dist | \
  docker build -f apps/gateway/Dockerfile -t gateway:checked -
```

`build:remote` must emit a self-contained Node ESM bundle at `apps/gateway/dist/server.mjs`, including its WebSocket dependency, and the PWA static output at `apps/pwa/dist/`. It does not require a DSH source checkout or Managed Runtime build. CI streams an explicit minimal tar build context, avoiding accidental source/secret inclusion even with legacy Docker. The Docker-specific ignore file also admits only these generated application bytes when building from the repository directory with BuildKit. The runtime image contains neither source dependencies nor workspace/session files; the container runs as the unprivileged `node` user with `node /app/server.mjs`.

Runtime defaults are `DSH_GATEWAY_HOST=0.0.0.0`, `PORT=8080`, and `DSH_GATEWAY_STATIC_DIR=/app/public`. Configure `DSH_GATEWAY_PUBLIC_URL=https://gateway.example.com/dsh` at deployment. Shared static-token authentication is deployment runtime configuration only: mount a token file read-only and set `DSH_GATEWAY_TOKEN_FILE`; direct `DSH_GATEWAY_TOKEN` is an alternative. Never pass authentication material as image build arguments, labels, checked-in files, or Actions artifacts. The image smoke mounts an independently generated disposable token after building and probes `/dsh/health`, bundled PWA delivery, unauthenticated denial, cookie login/me/logout, and a mock connector registration plus browser WebSocket request/response roundtrip. The isolated smoke overrides `NODE_ENV=test` solely to permit its loopback HTTP public URL; deployment keeps the image's production default and requires HTTPS. It never touches the running DSH instance.

## Checks, artifacts and publication

The checks job and independent image-build/smoke job have only `contents: read`. Publishing requires both jobs to succeed. The exact image that passed smoke is exported with `docker save`, transferred as a run/attempt-specific artifact, and loaded by the publishing job; it is not rebuilt with registry credentials. Only that job has `packages: write`. Pull requests cannot reach it. Downloaded metadata is validated against run, attempt, repository, commit and channel before publication.

The image name is `ghcr.io/<lowercase-owner>/<lowercase-repository>-gateway`. GHCR package visibility must be set to **public** by the repository/package administrator after its first creation; pushing with `GITHUB_TOKEN` does not itself guarantee public visibility. No administrator or personal token is required by CI. The OCI source label associates the image with its repository.

Version metadata uses the existing product `resolveVersion` implementation, without rewriting manifests. Master builds always use a UTC timestamp version, including tagged master commits. Supported release tags use their exact version. Tags are:

- `build-<UTC timestamp>-<full commit SHA>-<run ID>-<attempt>`: unique immutable build identity. An existing tag is reused only if its image config digest matches the checked image; it is never replaced.
- `master`: moving development channel, published only when the built SHA still matches live master.
- `<major>.<minor>.0`: stable release channel; an existing tag succeeds only if it already points to the exact immutable manifest and is never replaced. No ambiguous `latest` tag is published.

Channel promotion uses the exact registry manifest digest from the immutable upload, not a second local image push. If publishing fails after that upload, rerun failed jobs while the checked image artifact is still available. The publisher uses the attempt from the successful image job so it can resume without rebuilding or pushing the immutable tag again. Rerunning all jobs builds a new image and uses a new immutable build tag.

Image builds for master are cancellable. Publishing is serialized across channels without cancellation. The live GitHub ref is checked before any publication and again after immutable upload, immediately before channel promotion; obsolete builds cannot knowingly rewind `master`. If master advances during upload, only the immutable image remains. GHCR offers no compare-and-swap tied to a GitHub ref, so a push arriving between the final ref check and registry tag update remains a bounded cross-system race; this is not an atomic deployment mechanism. Consumers that require exact identity should use the immutable tag or image digest. Release refs are checked too, including annotated-tag dereferencing.

## Local validation and limits

Focused metadata and workflow tests cover timestamp/exact release versions, unique rerun tags, invalid refs, PR exclusion, stale master and moved release rejection, publishing identity, action pinning, permissions and required-job gating. The existing VSIX workflow tests remain applicable. Container smoke validates the actual bundled outputs. Hosted Actions permissions, package visibility and public GHCR availability require a real run after review; no workflow, image, deployment or Git ref is pushed by local implementation work.

The runtime base is pinned to an exact Node version and the verified Docker Hub manifest digest, not a mutable major alias. Base-image security updates must be deliberately reviewed. Immutable application tags are enforced by CI conventions, not an external registry immutability policy; limit package write access accordingly.
