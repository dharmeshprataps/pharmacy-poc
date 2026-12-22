import { useMemo, useState } from 'react'
import { api, errorMessage, formatBusinessDate, type User } from '../api'
import { Icon } from '../components/Icons'
import { Alert, Field, PageHeader, StatusPill } from '../components/Ui'
import { CheckboxField, ErrorPanel, formatMoney, formatNumber, formatQty, LoadingPanel, OpTabs, OpsEmpty, ResultMeta, SearchForm, SelectField, TextAreaField, useApi } from '../components/Ops'

interface CustomerSummary {
  id: string
  name: string
  phone: string | null
  gstin: string | null
  type: 'individual' | 'business'
  stateCode: string | null
  active: boolean
  creditLimitPaise: number
  consentReminders: boolean
  balancePaise: number
  outstandingPaise: number
  createdAt: string
}

interface CustomerListResponse {
  items: CustomerSummary[]
  total: number
  q: string | null
}

interface CustomerRequestView {
  id: string
  customerId: string | null
  customerName: string | null
  customerPhone: string | null
  productId: string
  productName: string
  skuCode: string
  baseUnitLabel: string
  qtyBase: number
  status: 'waiting' | 'partially_ready' | 'ready' | 'completed' | 'cancelled'
  source: string
  readyQtyBase: number
  availableSaleableBase: number
  notes: string | null
  createdAt: string
  updatedAt: string
}

interface RequestListResponse {
  items: CustomerRequestView[]
  total: number
}

interface ProductOption {
  id: string
  name: string
  skuCode: string
  baseUnitLabel: string
}

const STATUS_LABELS: Record<CustomerRequestView['status'], string> = {
  waiting: 'Waiting',
  partially_ready: 'Partly ready',
  ready: 'Ready',
  completed: 'Completed',
  cancelled: 'Cancelled',
}

function statusTone(status: CustomerRequestView['status']): 'warn' | 'info' | 'good' | 'neutral' {
  if (status === 'waiting') return 'warn'
  if (status === 'partially_ready') return 'info'
  if (status === 'ready' || status === 'completed') return 'good'
  return 'neutral'
}

const EMPTY_CUSTOMER = { name: '', phone: '', type: 'individual', gstin: '', creditLimit: '', address: '' }
const EMPTY_REQUEST = { customerId: '', customerName: '', productId: '', qtyBase: '1', notes: '', createShortage: true }

export default function CustomersPage({ user }: { user: User }) {
  const canManageCustomers = user.permissions.includes('customer.manage')
  const canManageRequests = canManageCustomers || user.permissions.includes('shortage.manage')
  const [activeTab, setActiveTab] = useState<'customers' | 'requests'>('customers')
  const [customerQueryInput, setCustomerQueryInput] = useState('')
  const [customerQuery, setCustomerQuery] = useState('')
  const [requestQueryInput, setRequestQueryInput] = useState('')
  const [requestQuery, setRequestQuery] = useState('')

  const [showCustomerForm, setShowCustomerForm] = useState(false)
  const [customerForm, setCustomerForm] = useState(EMPTY_CUSTOMER)
  const [customerErrors, setCustomerErrors] = useState<Record<string, string>>({})
  const [customerSubmitting, setCustomerSubmitting] = useState(false)
  const [customerSubmitError, setCustomerSubmitError] = useState('')

  const [showRequestForm, setShowRequestForm] = useState(false)
  const [requestForm, setRequestForm] = useState(EMPTY_REQUEST)
  const [requestErrors, setRequestErrors] = useState<Record<string, string>>({})
  const [requestSubmitting, setRequestSubmitting] = useState(false)
  const [requestSubmitError, setRequestSubmitError] = useState('')

  const [notice, setNotice] = useState('')

  const customersPath = useMemo(() => {
    const params = new URLSearchParams({ limit: '200' })
    if (customerQuery.trim()) params.set('q', customerQuery.trim())
    return `/customers?${params.toString()}`
  }, [customerQuery])
  const customers = useApi<CustomerListResponse>(customersPath)

  const requestsPath = useMemo(() => {
    const params = new URLSearchParams({ limit: '200' })
    if (requestQuery.trim()) params.set('q', requestQuery.trim())
    return `/customer-requests?${params.toString()}`
  }, [requestQuery])
  const requests = useApi<RequestListResponse>(requestsPath)

  const productOptions = useApi<{ items: ProductOption[] }>(canManageRequests ? '/products?status=active&limit=100' : null)

  const switchTab = (id: string) => {
    const next = id === 'requests' ? 'requests' : 'customers'
    setActiveTab(next)
    setShowCustomerForm(false)
    setShowRequestForm(false)
    setCustomerSubmitError('')
    setRequestSubmitError('')
    setNotice('')
    // Keep the request form's customer picker complete: each tab runs its own search.
    setCustomerQueryInput('')
    setCustomerQuery('')
    setRequestQueryInput('')
    setRequestQuery('')
  }

  const customerUpdate = (key: keyof typeof EMPTY_CUSTOMER) => (value: string) => {
    setCustomerForm((prev) => ({ ...prev, [key]: value }))
    setCustomerErrors((prev) => {
      if (!prev[key]) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
  }

  const requestUpdate = (key: keyof typeof EMPTY_REQUEST) => (value: string) => {
    setRequestForm((prev) => ({ ...prev, [key]: value }))
    setRequestErrors((prev) => {
      if (!prev[key]) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
  }

  const submitCustomer = async (event: React.FormEvent) => {
    event.preventDefault()
    setCustomerSubmitError('')
    setNotice('')
    const errors: Record<string, string> = {}
    if (!customerForm.name.trim()) errors.name = 'Customer name is required.'
    else if (customerForm.name.trim().length > 120) errors.name = 'Customer name must be at most 120 characters.'
    if (customerForm.phone.trim() && !/^[0-9+\-() ]{6,20}$/.test(customerForm.phone.trim())) errors.phone = 'Phone may contain digits, spaces, +, - and parentheses (6-20 characters).'
    if (customerForm.gstin.trim() && !/^[0-9A-Za-z]{15}$/.test(customerForm.gstin.trim())) errors.gstin = 'GSTIN must be a valid 15-character GSTIN.'
    const limit = customerForm.creditLimit.trim() === '' ? 0 : Number(customerForm.creditLimit)
    if (!Number.isFinite(limit) || limit < 0) errors.creditLimit = 'Credit limit must be a non-negative rupee amount.'
    setCustomerErrors(errors)
    if (Object.keys(errors).length > 0) return
    setCustomerSubmitting(true)
    try {
      const created = await api<{ name: string }>('/customers', {
        method: 'POST',
        body: {
          name: customerForm.name.trim(),
          phone: customerForm.phone.trim() || null,
          type: customerForm.type,
          gstin: customerForm.gstin.trim().toUpperCase() || null,
          address: customerForm.address.trim() || null,
          creditLimitPaise: Math.round(limit * 100),
        },
      })
      setNotice(`Customer “${created.name}” added to the local customer book.`)
      setCustomerForm(EMPTY_CUSTOMER)
      setShowCustomerForm(false)
      setCustomerQueryInput('')
      setCustomerQuery('')
      customers.reload()
    } catch (error) {
      setCustomerSubmitError(errorMessage(error))
    } finally {
      setCustomerSubmitting(false)
    }
  }

  const submitRequest = async (event: React.FormEvent) => {
    event.preventDefault()
    setRequestSubmitError('')
    setNotice('')
    const errors: Record<string, string> = {}
    if (!requestForm.productId) errors.productId = 'Choose the medicine the customer is asking for.'
    const qty = Number(requestForm.qtyBase)
    if (!Number.isInteger(qty) || qty <= 0) errors.qtyBase = 'Quantity must be a positive whole number of base units.'
    setRequestErrors(errors)
    if (Object.keys(errors).length > 0) return
    setRequestSubmitting(true)
    try {
      const created = await api<CustomerRequestView>('/customer-requests', {
        method: 'POST',
        body: {
          customerId: requestForm.customerId || undefined,
          customerName: requestForm.customerName.trim() || undefined,
          productId: requestForm.productId,
          qtyBase: qty,
          notes: requestForm.notes.trim() || undefined,
          createShortage: requestForm.createShortage,
        },
      })
      setNotice(`Request for “${created.productName}” recorded as ${STATUS_LABELS[created.status].toLowerCase()}.`)
      setRequestForm(EMPTY_REQUEST)
      setShowRequestForm(false)
      setRequestQueryInput('')
      setRequestQuery('')
      setActiveTab('requests')
      requests.reload()
    } catch (error) {
      setRequestSubmitError(errorMessage(error))
    } finally {
      setRequestSubmitting(false)
    }
  }

  const customerData = customers.data
  const requestData = requests.data
  const customerItems = customerData?.items ?? []
  const requestItems = requestData?.items ?? []

  const tabs = [
    { id: 'customers', label: 'Customers', count: customerData?.total, icon: 'customers' as const },
    { id: 'requests', label: 'Customer requests', count: requestData?.total, icon: 'reorder' as const },
  ]

  const headerAction =
    activeTab === 'customers' ? (
      canManageCustomers ? (
        <button type="button" className="btn btn-primary" onClick={() => setShowCustomerForm((open) => !open)}>
          <Icon name={showCustomerForm ? 'close' : 'plus'} size={17} /> {showCustomerForm ? 'Close form' : 'Add customer'}
        </button>
      ) : (
        <StatusPill tone="neutral">Read-only for your role</StatusPill>
      )
    ) : canManageRequests ? (
      <button type="button" className="btn btn-primary" onClick={() => setShowRequestForm((open) => !open)}>
        <Icon name={showRequestForm ? 'close' : 'plus'} size={17} /> {showRequestForm ? 'Close form' : 'Add request'}
      </button>
    ) : (
      <StatusPill tone="neutral">Read-only for your role</StatusPill>
    )

  return (
    <div className="ops-page">
      <PageHeader
        eyebrow="CRM-01 – CRM-02 · FIN-02"
        title="Customers & requests"
        description="Minimal customer profiles and a request queue that follows every shortage through to fulfilment — read from the local customer ledger."
        actions={headerAction}
      />

      {notice && (
        <Alert tone="success" title="Customer book updated" onDismiss={() => setNotice('')}>
          {notice}
        </Alert>
      )}

      <OpTabs tabs={tabs} active={activeTab} onChange={switchTab} label="Customers and requests" panelId="customers-panel" />

      <div id="customers-panel" role="tabpanel" aria-labelledby={`customers-panel-tab-${activeTab}`}>
        {activeTab === 'customers' && (
          <>
            {showCustomerForm && canManageCustomers && (
              <section className="panel ops-panel" aria-label="Add customer">
                <div className="panel-heading">
                  <div>
                    <span className="eyebrow">New customer profile</span>
                    <h3>Add a customer</h3>
                  </div>
                  <button type="button" className="icon-button" onClick={() => setShowCustomerForm(false)} aria-label="Close add customer form">
                    <Icon name="close" size={18} />
                  </button>
                </div>
                <p className="panel-sub">Only the identifiers needed to recognise the customer and manage credit are recorded. Duplicate phone numbers are rejected by the local server unless explicitly allowed.</p>
                {customerSubmitError && (
                  <Alert tone="error" title="The customer was not added">
                    {customerSubmitError}
                  </Alert>
                )}
                <form className="inline-create-form" onSubmit={submitCustomer} noValidate>
                  <div className="form-grid">
                    <Field label="Customer name" name="customerName" value={customerForm.name} onChange={customerUpdate('name')} required placeholder="e.g. Synthetic Walk-in Customer" error={customerErrors.name} />
                    <Field label="Phone" name="customerPhone" value={customerForm.phone} onChange={customerUpdate('phone')} inputMode="tel" placeholder="e.g. 9000000999" error={customerErrors.phone} hint="Digits, spaces, +, - and parentheses; 6–20 characters." />
                    <SelectField
                      label="Customer type"
                      name="customerType"
                      value={customerForm.type}
                      onChange={customerUpdate('type')}
                      options={[
                        { value: 'individual', label: 'Individual' },
                        { value: 'business', label: 'Business' },
                      ]}
                    />
                    <Field label="GSTIN (business only)" name="customerGstin" value={customerForm.gstin} onChange={customerUpdate('gstin')} placeholder="e.g. 27ABCDE1234F1Z5" error={customerErrors.gstin} />
                    <Field label="Credit limit (₹)" name="creditLimit" value={customerForm.creditLimit} onChange={customerUpdate('creditLimit')} inputMode="decimal" placeholder="0" error={customerErrors.creditLimit} hint="Leave blank for no credit limit." />
                    <Field label="Address" name="customerAddress" value={customerForm.address} onChange={customerUpdate('address')} placeholder="Optional address" />
                  </div>
                  <div className="form-actions">
                    <button type="button" className="btn btn-ghost" onClick={() => setShowCustomerForm(false)} disabled={customerSubmitting}>
                      Cancel
                    </button>
                    <button type="submit" className="btn btn-primary" disabled={customerSubmitting}>
                      {customerSubmitting ? <span className="btn-spinner" aria-hidden="true" /> : <Icon name="plus" size={16} />}
                      {customerSubmitting ? 'Saving customer…' : 'Save customer'}
                    </button>
                  </div>
                </form>
              </section>
            )}

            <section className="panel ops-panel">
              <div className="panel-heading">
                <div>
                  <span className="eyebrow">Customer book</span>
                  <h3>Search customers</h3>
                </div>
                {customerData && <span className="panel-count">{formatNumber(customerData.total)} customer{customerData.total === 1 ? '' : 's'}</span>}
              </div>

              <div className="ops-toolbar">
                <SearchForm
                  label="Search customers"
                  value={customerQueryInput}
                  onChange={setCustomerQueryInput}
                  onSubmit={() => setCustomerQuery(customerQueryInput)}
                  onClear={() => {
                    setCustomerQueryInput('')
                    setCustomerQuery('')
                  }}
                  placeholder="Name, phone or GSTIN…"
                />
              </div>

              {customerData && (
                <ResultMeta>
                  Showing {formatNumber(customerItems.length)} of {formatNumber(customerData.total)} customer{customerData.total === 1 ? '' : 's'}
                  {customerQuery.trim() ? ` matching “${customerQuery.trim()}”` : ''}.
                </ResultMeta>
              )}

              {customers.error && !customerData && <ErrorPanel message={customers.error} onRetry={customers.reload} />}
              {customers.loading && !customerData && <LoadingPanel label="Loading the customer book…" />}
              {customerData && customers.error && <Alert tone="warning" title="The customer list could not be refreshed">{customers.error}</Alert>}

              {customerData && customerItems.length === 0 && (
                <OpsEmpty icon="customers" title={customerQuery.trim() ? 'No customers match this search.' : 'No customers recorded yet.'}>
                  {customerQuery.trim() ? 'Try a different name, phone number or GSTIN.' : 'Add the first customer to start tracking requests and credit balances.'}
                  {customerQuery.trim() && (
                    <span className="ops-empty-actions">
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => {
                          setCustomerQueryInput('')
                          setCustomerQuery('')
                        }}
                      >
                        Clear search
                      </button>
                    </span>
                  )}
                </OpsEmpty>
              )}

              {customerData && customerItems.length > 0 && (
                <div className="table-wrap">
                  <table className="data-table ops-table">
                    <caption className="sr-only">Customers</caption>
                    <thead>
                      <tr>
                        <th>Customer</th>
                        <th>Phone</th>
                        <th>Type</th>
                        <th>GSTIN</th>
                        <th>Credit limit</th>
                        <th>Outstanding</th>
                        <th>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {customerItems.map((customer) => (
                        <tr key={customer.id}>
                          <td>
                            <strong>{customer.name}</strong>
                            <span className="cell-sub">Added {formatBusinessDate(customer.createdAt.slice(0, 10))}</span>
                          </td>
                          <td>{customer.phone ?? '—'}</td>
                          <td>{customer.type === 'business' ? 'Business' : 'Individual'}</td>
                          <td>{customer.gstin ? <code className="ops-code">{customer.gstin}</code> : '—'}</td>
                          <td>{formatMoney(customer.creditLimitPaise)}</td>
                          <td>
                            <strong>{formatMoney(customer.outstandingPaise)}</strong>
                            {customer.balancePaise !== 0 && <span className="cell-sub">ledger balance {formatMoney(customer.balancePaise)}</span>}
                          </td>
                          <td>
                            <StatusPill tone={customer.active ? 'good' : 'neutral'}>{customer.active ? 'Active' : 'Archived'}</StatusPill>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </>
        )}

        {activeTab === 'requests' && (
          <>
            {!canManageRequests && (
              <Alert tone="info" title="Read-only for your role">
                Your role can view customer requests. Adding a request needs customer or shortage access.
              </Alert>
            )}

            {showRequestForm && canManageRequests && (
              <section className="panel ops-panel" aria-label="Add customer request">
                <div className="panel-heading">
                  <div>
                    <span className="eyebrow">New customer request</span>
                    <h3>Record a request</h3>
                  </div>
                  <button type="button" className="icon-button" onClick={() => setShowRequestForm(false)} aria-label="Close add request form">
                    <Icon name="close" size={18} />
                  </button>
                </div>
                <p className="panel-sub">The request starts as “waiting”. When “add to shortage book” is ticked, the same transaction also opens a linked shortage so the reorder book sees the unmet demand.</p>
                {requestSubmitError && (
                  <Alert tone="error" title="The request was not recorded">
                    {requestSubmitError}
                  </Alert>
                )}
                <form className="inline-create-form" onSubmit={submitRequest} noValidate>
                  <div className="form-grid">
                    <SelectField
                      label="Customer"
                      name="requestCustomer"
                      value={requestForm.customerId}
                      onChange={requestUpdate('customerId')}
                      options={[{ value: '', label: 'Walk-in / no saved customer' }, ...customerItems.map((customer) => ({ value: customer.id, label: customer.name }))]}
                      hint="Saved customers keep their phone and credit balance linked to the request."
                    />
                    <Field label="Customer name (optional)" name="requestCustomerName" value={requestForm.customerName} onChange={requestUpdate('customerName')} placeholder="Used for walk-in requests" hint="Ignored when a saved customer is chosen without a name." />
                    <SelectField
                      label="Medicine"
                      name="requestProduct"
                      value={requestForm.productId}
                      onChange={requestUpdate('productId')}
                      required
                      error={requestErrors.productId}
                      options={[
                        { value: '', label: productOptions.loading ? 'Loading medicines…' : 'Choose a medicine…' },
                        ...(productOptions.data?.items ?? []).map((product) => ({ value: product.id, label: `${product.name} — ${product.skuCode}` })),
                      ]}
                      hint={productOptions.error ? `Medicines could not be loaded: ${productOptions.error}` : 'Only active medicines can be requested.'}
                    />
                    <Field label="Quantity (base units)" name="requestQty" value={requestForm.qtyBase} onChange={requestUpdate('qtyBase')} required inputMode="numeric" error={requestErrors.qtyBase} hint="Whole base units, for example 10 tablets." />
                    <TextAreaField label="Notes (optional)" name="requestNotes" value={requestForm.notes} onChange={requestUpdate('notes')} className="field-span-2" placeholder="Anything the counter team should know about this request." />
                  </div>
                  <CheckboxField label="Add to the shortage book" name="createShortage" checked={requestForm.createShortage} onChange={(checked) => setRequestForm((prev) => ({ ...prev, createShortage: checked }))} hint="Opens a linked shortage entry in the same transaction when ticked." />
                  <div className="form-actions">
                    <button type="button" className="btn btn-ghost" onClick={() => setShowRequestForm(false)} disabled={requestSubmitting}>
                      Cancel
                    </button>
                    <button type="submit" className="btn btn-primary" disabled={requestSubmitting}>
                      {requestSubmitting ? <span className="btn-spinner" aria-hidden="true" /> : <Icon name="plus" size={16} />}
                      {requestSubmitting ? 'Recording request…' : 'Record request'}
                    </button>
                  </div>
                </form>
              </section>
            )}

            <section className="panel ops-panel">
              <div className="panel-heading">
                <div>
                  <span className="eyebrow">Request queue</span>
                  <h3>Customer requests</h3>
                </div>
                {requestData && <span className="panel-count">{formatNumber(requestData.total)} request{requestData.total === 1 ? '' : 's'}</span>}
              </div>

              <div className="ops-toolbar">
                <SearchForm
                  label="Search customer requests"
                  value={requestQueryInput}
                  onChange={setRequestQueryInput}
                  onSubmit={() => setRequestQuery(requestQueryInput)}
                  onClear={() => {
                    setRequestQueryInput('')
                    setRequestQuery('')
                  }}
                  placeholder="Customer, phone or medicine…"
                />
              </div>

              {requestData && (
                <ResultMeta>
                  Showing {formatNumber(requestItems.length)} of {formatNumber(requestData.total)} request{requestData.total === 1 ? '' : 's'}
                  {requestQuery.trim() ? ` matching “${requestQuery.trim()}”` : ''}. “Eligible now” is the saleable stock the ledger reports for that medicine right now.
                </ResultMeta>
              )}

              {requests.error && !requestData && <ErrorPanel message={requests.error} onRetry={requests.reload} />}
              {requests.loading && !requestData && <LoadingPanel label="Loading customer requests…" />}
              {requestData && requests.error && <Alert tone="warning" title="The request list could not be refreshed">{requests.error}</Alert>}

              {requestData && requestItems.length === 0 && (
                <OpsEmpty icon="reorder" title={requestQuery.trim() ? 'No requests match this search.' : 'No customer requests yet.'}>
                  {requestQuery.trim() ? 'Try a different customer name, phone or medicine.' : canManageRequests ? 'Use “Add request” to record a medicine a customer is waiting for.' : 'Requests recorded at the counter will appear here.'}
                  {requestQuery.trim() && (
                    <span className="ops-empty-actions">
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => {
                          setRequestQueryInput('')
                          setRequestQuery('')
                        }}
                      >
                        Clear search
                      </button>
                    </span>
                  )}
                </OpsEmpty>
              )}

              {requestData && requestItems.length > 0 && (
                <div className="table-wrap">
                  <table className="data-table ops-table">
                    <caption className="sr-only">Customer requests</caption>
                    <thead>
                      <tr>
                        <th>Medicine</th>
                        <th>Customer</th>
                        <th>Requested</th>
                        <th>Ready</th>
                        <th>Eligible now</th>
                        <th>Status</th>
                        <th>Logged</th>
                      </tr>
                    </thead>
                    <tbody>
                      {requestItems.map((request) => (
                        <tr key={request.id}>
                          <td>
                            <strong>{request.productName}</strong>
                            <span className="cell-sub">
                              <code className="ops-code">{request.skuCode}</code>
                            </span>
                          </td>
                          <td>
                            {request.customerName ?? 'Walk-in customer'}
                            {request.customerPhone && <span className="cell-sub">{request.customerPhone}</span>}
                          </td>
                          <td>{formatQty(request.qtyBase, request.baseUnitLabel)}</td>
                          <td>{formatNumber(request.readyQtyBase)}</td>
                          <td>{formatQty(request.availableSaleableBase, request.baseUnitLabel)}</td>
                          <td>
                            <StatusPill tone={statusTone(request.status)}>{STATUS_LABELS[request.status]}</StatusPill>
                          </td>
                          <td>{formatBusinessDate(request.createdAt.slice(0, 10))}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </>
        )}
      </div>
    </div>
  )
}
