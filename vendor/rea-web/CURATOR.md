# REA-Web integration

Source [Atharvsinh-codez/REA-Web at c34aeaa](https://github.com/Atharvsinh-codez/REA-Web/tree/c34aeaa319d54a38890b4b67e3852bce2b35d211). The original MIT license and companion licenses are included.

Curator bundles `reverse-engineer-website` with its scripts, lockfile, references and companion skills for design-to-code, motion, interaction, showcases, UI review, font matching and migration. Optional unrelated authoring skills are outside this integration.

Curator runs `capture.mjs` on the server with an isolated environment and no automatic asset downloads. Authenticated API requests reject redirects. The worker stages the remaining tools and references in a temporary directory alongside the generated application. The browser launcher supports Daytona Chromium and pinned DNS. The reference probe filters requests to same-origin GET and HEAD and blocks service workers. The snapshot tool hides the Next.js development toolbar. The runner limits visual retries and removes the working directory after the run.

When updating upstream, preserve these adaptations and licenses. Verify the capture, slice, probe, snapshot and comparison workflow in a disposable sandbox.
