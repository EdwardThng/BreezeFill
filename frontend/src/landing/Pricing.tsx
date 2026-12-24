import { Arrow } from "./Hero";
import { CONTACT_EMAIL, GET_ROUTE, PRICE } from "./config";
import WindMark from "./WindMark";

// What the subscription actually buys. Written as capability and support,
// never as a change to how the software behaves: the refusals are the product
// and they are identical at every price.
const INCLUDED = [
  "Unlimited claims, on every insurer form the extension can read",
  "The described forms — AIA and Great Eastern group hospital & surgical — plus any form it meets, read from the page",
  "Updates as insurers change their forms, delivered automatically through Chrome",
  "Support by email, answered by the person who wrote it",
];

// The custom plan (2026-12-24, the owner's call), for a clinic with several
// doctors. The price is agreed in conversation. It is the same product, so the
// list says only what is different about buying it for a group.
const CLINIC = [
  "A price agreed with you, based on how many people fill forms",
  "An account for each doctor, with their own clinic details and signature",
  "A sign-in for each member of staff who fills forms",
];

const CLINIC_MAIL = `mailto:${CONTACT_EMAIL}?subject=${encodeURIComponent("BreezeFill for our clinic")}`;

export default function Pricing() {
  return (
    <div className="band price-band">
      <section className="section pricing" id="pricing" aria-labelledby="pricing-title">
        <div className="pricing-copy">
          <h2 id="pricing-title">One doctor, or the whole clinic.</h2>
          {/* One subscription is one person (the owner's call, 2026-11-22): a
              licence term, stated and not enforced. */}
          <p className="section-lede">
            No per-claim charge and no per-form charge. Each subscription is for
            one person: the doctor, or the member of staff who fills the forms.
          </p>
        </div>

        <div className="price-plans">
          <article className="price-card" aria-labelledby="plan-solo">
            <WindMark className="price-mark" />
            <div className="price-head">
              <h3 id="plan-solo">Solo</h3>
              <p>For one person filling forms.</p>
            </div>
            <p className="price">
              <span className="price-currency">{PRICE.currency}</span>
              <span className="price-amount">{PRICE.amount}</span>
              <span className="price-period">per {PRICE.period}, one user</span>
            </p>
            {/* Through /get rather than straight to Stripe, so the price and the
                install are read in that order. One funnel; see GET_ROUTE. */}
            <a className="act act-navy" href={GET_ROUTE}>
              Get BreezeFill
              <Arrow />
            </a>
            <div className="price-list">
              <h4>Includes</h4>
              <ul className="price-included">
                {INCLUDED.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </div>
          </article>

          <article className="price-card is-clinic" aria-labelledby="plan-clinic">
            <div className="price-head">
              <h3 id="plan-clinic">Clinic</h3>
              <p>For a practice with several doctors.</p>
            </div>
            <p className="price">
              <span className="price-amount">Custom</span>
              <span className="price-period">priced on the size of your team</span>
            </p>
            <a className="act act-sky" href={CLINIC_MAIL}>
              Talk to us
              <Arrow />
            </a>
            <div className="price-list">
              <h4>Everything in Solo, plus</h4>
              <ul className="price-included">
                {CLINIC.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </div>
          </article>
        </div>

        {/* The honest caveat, in the pricing section rather than buried in a
            FAQ. A doctor deciding whether to pay should read this before they
            decide, not after. */}
        <p className="price-caveat">
          What it will not do does not change with the price: it still leaves a
          question blank rather than guess at it, still asks you to confirm
          anything it did not quote from your note, and still never presses submit.
        </p>
      </section>
    </div>
  );
}
