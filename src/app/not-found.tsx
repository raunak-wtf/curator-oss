import Link from "next/link";
import { BrandMark } from "@/components/brand-mark";

export default function NotFound() {
  return (
    <main className="not-published-page">
      <div className="not-published-atmosphere" aria-hidden="true" />
      <section className="not-published-card">
        <span className="not-published-brand">
          <BrandMark />
          Curator
        </span>
        <p className="not-published-code">404</p>
        <h1>Page or project not found</h1>
        <p className="not-published-copy">
          Nothing is being served at this address. The link may be mistyped, or if this is a published app URL, the
          owner may have unpublished it or moved it to another domain.
        </p>
        <div className="not-published-actions">
          <Link href="/">Build an app with Curator</Link>
          <a href="https://github.com/Raunak-dev-18/cognix-ai-appbuilder" target="_blank" rel="noreferrer">
            Read the docs
          </a>
        </div>
        <p className="not-published-hint">
          If you own this project, open it in Curator, publish the latest build, and confirm the domain shows as live.
        </p>
      </section>
    </main>
  );
}
