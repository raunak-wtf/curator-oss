# REA-Web integration

Source [Atharvsinh-codez/REA-Web at c34aeaa](https://github.com/Atharvsinh-codez/REA-Web/tree/c34aeaa319d54a38890b4b67e3852bce2b35d211). The original MIT license and companion licenses are included.

Curator bundles `reverse-engineer-website` with its scripts, lockfile, references and companion skills for design-to-code, motion, interaction, showcases, UI review, font matching and migration. Optional unrelated authoring skills are outside this integration.

Curator runs `capture.mjs` on the server with an isolated environment and no automatic asset downloads. Authenticated API requests reject redirects. The worker stages the remaining tools and references in a temporary directory alongside the generated application. The browser launcher supports Daytona Chromium and pinned DNS. The reference probe filters requests to same-origin GET and HEAD and blocks service workers. The snapshot tool hides the Next.js development toolbar. The runner limits visual retries and removes the working directory after the run.

When updating upstream, preserve these adaptations and licenses. Verify the capture, slice, probe, snapshot and comparison workflow in a disposable sandbox.

## Rendered motion checks

Curator probes the reference and build at 390 × 844 and 1440 × 900. Each probe samples up to two large canvas, Lottie or Spline surfaces. The browser captures composited frames at idle, during pointer movement and while settling. The agent receives a filmstrip and a trace of frame changes. These measurements can reveal a frozen scene or a missing pointer response. They cannot recover shader code, identify an exact physics model or prove that every animation matches. Mobile checks use a narrow browser viewport and a simulated pointer.

Run `node --import tsx scripts/test-clone-motion.mjs` from the repository root with a WebGL-capable Chrome or Edge installation. The test installs the locked probe dependencies in a temporary directory, serves a local spring and WebGL fixture, compares frozen and working versions, and checks that covered surfaces are flagged. It needs no model credentials.

## Fidelity measurements

The review target is at most 0.01% mismatch on each viewport. The original pixelmatch measurement tolerates small color changes and excludes anti-aliasing. The separate strict count compares every normalized RGBA pixel, including animated regions. A single channel changing by one level can make a whole animated background count as different. The tool reports both measurements and supplies the agent with recurring color differences, their coordinates, layout boxes and type metrics. Screen captures from different machines can also use different system fonts.

For a flat field with a single changing color channel, Curator estimates a sinusoidal period, midpoint and amplitude from seven timestamped samples. The fit is an approximation. The agent compares two successful fits without assuming the same start phase. It receives a limited number of repair passes to avoid spending credits on indefinite retries.

The local motion test also runs the controlled fixture at 800, 1600 and 2400 ms with 16 ms animation steps. It checks identical and frozen controls at both viewport sizes. This diagnostic only covers the fixture's JavaScript animation timeline. It cannot synchronize third-party screenshots, media playback or CSS compositor animation. Passing the control does not establish AI reconstruction quality.
