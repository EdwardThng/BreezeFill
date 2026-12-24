import { Arrow } from "./Hero";

/** The way into the demo. /try asks for the code before anything opens. */
export default function TryIt() {
  return (
    <section className="section try-it" id="try" aria-labelledby="try-title">
      <div className="try-it-tile">
        <h2 id="try-title">Try it out here.</h2>
        <div className="try-it-copy">
          <p>
            Fill an insurer's form yourself, on this site. There is no account to
            set up and nothing to pay. All you need is the demo code we gave you.
          </p>
          <a className="act act-navy" href="/try">
            Open the demo
            <Arrow />
          </a>
        </div>
      </div>
    </section>
  );
}
