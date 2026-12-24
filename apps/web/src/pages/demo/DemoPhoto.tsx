import type { DemoScenarioId } from './scenarios';

/**
 * A drawing standing in for the customer's photo. Drawn here, so the sandbox ships no image
 * files and borrows nobody's picture. Colors come from the design tokens through the classes.
 */
export function DemoPhoto({ scenario, caption }: { scenario: DemoScenarioId; caption: string }) {
  return (
    <figure className="qr-demo-photo">
      <svg viewBox="0 0 320 180" role="img" aria-label={caption}>
        <rect className="qr-demo-photo__sky" width="320" height="180" />
        {scenario === 'roof' ? <Roof /> : scenario === 'hvac' ? <Condenser /> : <Pipe />}
      </svg>
      <figcaption className="qr-muted">{caption}. An illustration, not a real photo.</figcaption>
    </figure>
  );
}

function Roof() {
  return (
    <>
      <polygon className="qr-demo-photo__mid" points="20,150 160,40 300,150" />
      <polygon className="qr-demo-photo__dark" points="120,96 176,96 190,124 108,124" />
      <rect className="qr-demo-photo__ink" x="206" y="92" width="22" height="30" />
      <line className="qr-demo-photo__accent" x1="204" y1="124" x2="236" y2="118" />
      <g className="qr-demo-photo__line">
        <line x1="62" y1="118" x2="258" y2="118" />
        <line x1="92" y1="94" x2="228" y2="94" />
        <line x1="122" y1="70" x2="198" y2="70" />
      </g>
      <rect className="qr-demo-photo__ground" y="150" width="320" height="30" />
    </>
  );
}

function Condenser() {
  return (
    <>
      <rect className="qr-demo-photo__ground" y="140" width="320" height="40" />
      <rect className="qr-demo-photo__mid" x="96" y="52" width="128" height="96" rx="6" />
      <circle className="qr-demo-photo__dark" cx="160" cy="84" r="24" />
      <g className="qr-demo-photo__line">
        <line x1="108" y1="118" x2="212" y2="118" />
        <line x1="108" y1="128" x2="212" y2="128" />
        <line x1="108" y1="138" x2="212" y2="138" />
        <line x1="160" y1="60" x2="160" y2="108" />
        <line x1="136" y1="84" x2="184" y2="84" />
      </g>
      <g className="qr-demo-photo__accent-fill">
        <ellipse cx="92" cy="140" rx="16" ry="7" />
        <ellipse cx="108" cy="132" rx="11" ry="5" />
        <ellipse cx="226" cy="142" rx="14" ry="6" />
      </g>
      <rect className="qr-demo-photo__ink" x="262" y="40" width="10" height="110" />
      <rect className="qr-demo-photo__ink" x="286" y="40" width="10" height="110" />
    </>
  );
}

function Pipe() {
  return (
    <>
      <rect className="qr-demo-photo__ground" width="320" height="180" />
      <rect className="qr-demo-photo__mid" x="24" y="150" width="272" height="14" />
      <rect className="qr-demo-photo__ink" x="150" y="0" width="16" height="70" />
      <rect className="qr-demo-photo__ink" x="150" y="86" width="16" height="64" />
      <rect className="qr-demo-photo__dark" x="140" y="112" width="36" height="14" rx="3" />
      <g className="qr-demo-photo__accent">
        <line x1="166" y1="78" x2="214" y2="58" />
        <line x1="166" y1="78" x2="222" y2="82" />
        <line x1="166" y1="78" x2="208" y2="104" />
        <line x1="150" y1="78" x2="108" y2="62" />
        <line x1="150" y1="78" x2="102" y2="90" />
      </g>
      <ellipse className="qr-demo-photo__accent-fill" cx="170" cy="152" rx="92" ry="9" />
    </>
  );
}
