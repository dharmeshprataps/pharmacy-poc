import type { ModuleDefinition } from '../routes'
import { Icon } from '../components/Icons'
import { PageHeader, StatusPill } from '../components/Ui'

export default function ModulePage({ module }: { module: ModuleDefinition }) {
  return (
    <div className="module-page">
      <PageHeader
        eyebrow={module.kicker}
        title={module.title}
        description={module.summary}
        actions={<StatusPill tone="info">In delivery</StatusPill>}
      />

      <section className="panel module-hero">
        <div className="module-hero-copy">
          <div className="module-icon-tile">
            <Icon name={module.icon} size={30} />
          </div>
          <div>
            <span className="eyebrow">Module preview</span>
            <h2>Built in reviewed slices, connected to the local ledger.</h2>
            <p>
              This screen is a deliberate placeholder. The workflow behind it is being implemented and tested as a reviewed slice; it will appear here once its API, permissions and
              end-to-end checks are merged. No sample totals are shown, so nothing on this page can be mistaken for live shop data.
            </p>
          </div>
        </div>
        <div className="requirement-chips" aria-label="Requirements covered">
          {module.requirements.map((requirement) => (
            <span className="requirement-chip" key={requirement}>
              {requirement}
            </span>
          ))}
        </div>
      </section>

      <div className="module-grid">
        <section className="panel">
          <div className="panel-heading">
            <div>
              <span className="eyebrow">Scope</span>
              <h3>What will live here</h3>
            </div>
          </div>
          <ul className="capability-list">
            {module.capabilities.map((capability) => (
              <li key={capability}>
                <span className="capability-check">
                  <Icon name="check" size={15} />
                </span>
                <span>{capability}</span>
              </li>
            ))}
          </ul>
        </section>

        <aside className="panel module-aside">
          <div className="panel-heading">
            <div>
              <span className="eyebrow">Delivery path</span>
              <h3>How this module reaches you</h3>
            </div>
          </div>
          <ol className="delivery-path">
            <li>
              <span className="delivery-dot delivery-dot-done" />
              <div>
                <strong>Requirements and contracts</strong>
                <span>Acceptance criteria are fixed in the project backlog before coding.</span>
              </div>
            </li>
            <li>
              <span className="delivery-dot delivery-dot-active" />
              <div>
                <strong>Service, validation and tests</strong>
                <span>Permissions, failure paths and ledger reconciliation are covered at the API boundary.</span>
              </div>
            </li>
            <li>
              <span className="delivery-dot" />
              <div>
                <strong>Screen and conductor approval</strong>
                <span>Every screen is captured, reviewed and explicitly approved before it is called done.</span>
              </div>
            </li>
          </ol>
          <div className="aside-note">
            <Icon name="shield" size={17} />
            <span>All data for this module will stay in the local SQLite database on this PC. Internet access is optional.</span>
          </div>
          <a className="text-link" href="https://github.com/dharmeshprataps/pharmacy-poc/issues" target="_blank" rel="noreferrer">
            Read the requirement issues <Icon name="arrowRight" size={15} />
          </a>
        </aside>
      </div>
    </div>
  )
}
