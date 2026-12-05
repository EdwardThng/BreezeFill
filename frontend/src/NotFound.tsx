import { useEffect } from "react";
import { Arrow } from "./landing/Hero";
import Nav from "./landing/Nav";

/**
 * Page not found: any page-like path the site does not draw, /product by
 * itself included (it only exists to hold /product/<section>). The server
 * sends this page with a 404 status; this is what a doctor sees.
 *
 * One sky tile like the hero, the heading low on the left and one way home.
 * The field of lines underneath is the logo's wind stroke — a straight run
 * into a curl — repeated as a breeze across the tile, drawn on once.
 */

type Stroke = { y: number; from: number; to: number; up: boolean };

// Rows across a 1440 x 380 field, clear of both edges once a curl is added,
// staggered so no two curls line up. Curls alternate up and down like the
// logo's middle and bottom strokes.
const STROKES: Stroke[] = [
  { y: 64, from: -40, to: 380, up: true },
  { y: 64, from: 520, to: 1010, up: false },
  { y: 64, from: 1150, to: 1480, up: true },
  { y: 126, from: 180, to: 760, up: false },
  { y: 126, from: 900, to: 1290, up: true },
  { y: 188, from: -40, to: 250, up: false },
  { y: 188, from: 390, to: 880, up: true },
  { y: 188, from: 1020, to: 1480, up: false },
  { y: 250, from: 90, to: 610, up: true },
  { y: 250, from: 750, to: 1180, up: false },
  { y: 312, from: -40, to: 420, up: false },
  { y: 312, from: 560, to: 1060, up: true },
  { y: 312, from: 1200, to: 1480, up: false },
];

// The logo's curl: a 29-unit arc from the end of the run, turning back
// 27 units and 19 up (or down).
const pathOf = ({ y, from, to, up }: Stroke) =>
  `M${from} ${y} H${to} A29 29 0 1 ${up ? 0 : 1} ${to - 27} ${up ? y - 19 : y + 19}`;

function Breeze() {
  return (
    <svg
      className="notfound-breeze"
      viewBox="0 0 1440 380"
      preserveAspectRatio="xMidYMax slice"
      aria-hidden="true"
      focusable="false"
    >
      {STROKES.map((stroke, i) => (
        <path
          key={i}
          d={pathOf(stroke)}
          pathLength={1}
          fill="none"
          stroke="currentColor"
          strokeWidth={9}
          strokeLinecap="round"
          style={{ ["--i" as string]: i }}
        />
      ))}
    </svg>
  );
}

export default function NotFound() {
  useEffect(() => {
    const previous = document.title;
    document.title = "Page not found · BreezeFill";
    return () => {
      document.title = previous;
    };
  }, []);

  return (
    <div className="home notfound">
      <Nav />
      <main className="notfound-tile">
        <div className="notfound-copy">
          <h1>Page not found</h1>
          <a className="act act-navy" href="/">
            Go to homepage
            <Arrow />
          </a>
        </div>
        <Breeze />
      </main>
    </div>
  );
}
