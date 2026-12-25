import { useEffect, useState } from "react";
import { GET_ROUTE } from "./config";
import Logo from "./Logo";

export default function Nav() {
  // The pill tightens once the page has scrolled, so it stops competing with
  // the hero's headline and reads as chrome over everything below it.
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 24);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  return (
    <nav className={"topbar" + (scrolled ? " is-scrolled" : "")} aria-label="Main">
      <a className="topbar-brand" href="/">
        <Logo />
        <span>BreezeFill</span>
      </a>
      <div className="topbar-links">
        <a href="/product/how">How it works</a>
        <a href="/product/privacy">Privacy</a>
        <a href="/product/try">Demo</a>
        <a href="/product/pricing">Pricing</a>
        <a href="/product/faq">FAQ</a>
      </div>
      <a className="topbar-signin" href="/signin">
        Sign in
      </a>
      <a className="topbar-cta" href={GET_ROUTE}>
        Get BreezeFill
      </a>
    </nav>
  );
}
