/**
 * Single source of truth for the counter-billing keyboard guide. Rendered in
 * the in-app shortcut guide and mirrored in the PR/evidence notes so the
 * published guide cannot drift from the handlers in BillingPage.
 *
 * Contract with the SYS-02 (#72) guidance: `/` search, F1/? guide, F2 hold,
 * F3 held bills, Alt+C customer, Alt+T tender, Ctrl+Enter post, Escape
 * back/close — predictable focus order, autofocus, Enter/Escape rules.
 */
export interface PosShortcut {
  keys: string
  action: string
  detail: string
  group: 'Lookup' | 'Cart & lots' | 'Payment' | 'Whole bill'
}

export const POS_SHORTCUT_GROUPS: PosShortcut['group'][] = ['Lookup', 'Cart & lots', 'Payment', 'Whole bill']

export const POS_SHORTCUTS: PosShortcut[] = [
  {
    keys: '/',
    action: 'Focus product search',
    detail: 'Search also autofocuses when the counter opens. From any field, press Esc to leave it, then /.',
    group: 'Lookup',
  },
  {
    keys: '↑ / ↓',
    action: 'Move through result rows',
    detail: 'Highlights a variant row (name, strength, pack, stock, rack, expiry). Only the highlighted row is added.',
    group: 'Lookup',
  },
  {
    keys: 'Enter',
    action: 'Add the highlighted variant',
    detail: 'Adds the highlighted result and moves focus to its quantity field. On a button, Enter activates that button.',
    group: 'Lookup',
  },
  {
    keys: 'Esc',
    action: 'Clear search / close',
    detail: 'Clears a non-empty search, closes the guide or held-bills panel, or leaves another field and returns focus to search. Closing the guide returns focus to the control you came from.',
    group: 'Lookup',
  },
  {
    keys: 'Enter (in quantity)',
    action: 'Confirm the line lots',
    detail: 'Confirms the batch/lot allocation shown for that line and returns focus to search. The same Confirm lots button is reachable with Tab for mouse or Tab users. Changing the quantity, unit or lot split clears the confirmation.',
    group: 'Cart & lots',
  },
  {
    keys: 'F2',
    action: 'Hold the current bill',
    detail: 'Saves the cart, lots, customer, discount, round-off, prescription and tenders as a sale draft (no stock reserved) and clears the counter. Resume it later with F3.',
    group: 'Whole bill',
  },
  {
    keys: 'F3',
    action: 'Held bills / resume',
    detail: 'Opens the held-bill list. ↑/↓ moves between held bills; Enter resumes the focused bill; Esc closes. Held bills survive navigation and reload.',
    group: 'Whole bill',
  },
  {
    keys: 'Alt+C',
    action: 'Focus customer',
    detail: 'Optional saved customer. Use ↑/↓ to choose one; Walk-in is the first option.',
    group: 'Payment',
  },
  {
    keys: 'Alt+T',
    action: 'Focus cash amount',
    detail: 'Tab to Cash tendered, or Tab/arrow through UPI, card and credit amounts. Tender allocations must still add up to the bill total.',
    group: 'Payment',
  },
  {
    keys: 'Ctrl+Enter',
    action: 'Post the sale',
    detail: 'Works from any field. While a post is in flight the button is disabled and a second Ctrl+Enter is ignored (no accidental double post). After an unconfirmed post the cart stays intact and the retry reuses the same idempotency key; if the earlier attempt was posted and the cart changed, the committed invoice is recovered instead of posting twice.',
    group: 'Whole bill',
  },
  {
    keys: 'Enter (after posting)',
    action: 'Print the receipt',
    detail: 'Focus moves to Print thermal receipt after a sale posts. Enter opens the printable receipt preview; a failed print can be retried without posting the sale again.',
    group: 'Payment',
  },
  {
    keys: 'F1 / ?',
    action: 'Toggle this shortcut guide',
    detail: 'F1 works from any field; ? works when not typing. Esc closes the guide and returns focus to the previous control.',
    group: 'Whole bill',
  },
]
