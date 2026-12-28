import { EXAMPLE_PRIVACY_NOTE } from './example-privacy.js';
import { HUTCHINSON, HUTCHINSON_DESIGN } from './hutchinson-project.js';
import { PaintFloorStudio } from './paint-floor-studio.js';

export function HutchinsonStudio({ onRoomExample }: { onRoomExample?: () => void }) {
  return (
    <PaintFloorStudio
      project={HUTCHINSON}
      publicTemplate
      autoImagine={false}
      initialDesign={HUTCHINSON_DESIGN}
      kicker="Listing example · address changed for privacy"
      sources={
        <>
          <ul>
            <li>
              Photos and floor plans: owner-supplied listing (Bright MLS photos; CubiCasa plans,
              “deemed highly reliable but not guaranteed”). {EXAMPLE_PRIVACY_NOTE}
            </li>
            <li>Ceiling height 9′: reported by the owner.</li>
            <li>
              New floors: Muse Image edits of each listing photo (prompts and hashes beside each
              image). Wall outlines: SAM 3.1 masks of every image.
            </li>
            <li>
              Quantities: the living-room recipe (2 coats; openings not deducted). Prices: an
              example catalog for this demo, not live offers. Labor is quoted separately.
            </li>
          </ul>
          <a href="#example/hutchinson-vanity/r1">Compare the two vanity estimates</a>
          {onRoomExample && (
            <button type="button" className="link-button" onClick={onRoomExample}>
              The measured-room example: work steps, quotes and Blender stages
            </button>
          )}
        </>
      }
    />
  );
}
