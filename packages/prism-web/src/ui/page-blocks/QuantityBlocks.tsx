import { Minus, Plus } from "lucide-react";
import { allPageBlocks, tallyOf, type PageStepper, type PageTally } from "@prism/page-protocol";
import { usePageContext } from "./page-context";

/** A quantity kept here: a round add button which grows into "− count +". Changing it asks nobody. */
export function StepperBlock({ block }: { block: PageStepper }) {
  const { form, actions } = usePageContext();
  const raw = form.values[block.id];
  const held = typeof raw === "number" ? raw : 0;
  return (
    <div className="page-row page-stepper" data-layout="inline">
      {held > 0 && (
        <>
          <button type="button" className="session-action is-icon" aria-label={block.removeLabel} disabled={actions.blocked}
            onClick={() => form.setValue(block.id, held - 1)}>
            <Minus size={22} aria-hidden="true" />
          </button>
          <p className="page-text-count">{held}</p>
        </>
      )}
      <button type="button" className="session-action primary is-icon" aria-label={block.addLabel}
        disabled={actions.blocked || held >= block.max} data-off={held >= block.max || undefined}
        onClick={() => form.setValue(block.id, held + 1)}>
        <Plus size={22} aria-hidden="true" />
      </button>
    </div>
  );
}

/** What the page's quantities add up to, drawn like the text of one entry. */
export function TallyBlock({ block }: { block: PageTally }) {
  const { page, form } = usePageContext();
  const { title, subtitle } = tallyOf(block, { blocks: allPageBlocks(page) }, form.values);
  return (
    <section className="page-section is-item" aria-live="polite">
      <header className="page-section-head">
        <h2>{title}</h2>
        {subtitle && <p>{subtitle}</p>}
      </header>
    </section>
  );
}
