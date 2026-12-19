import { useState } from 'react'

export type ResolutionDraft = {
  troubleshootingSteps: string[]
  possibleRootCause: string
  recommendedResolution: string
  safetyWarnings: string[]
}

type Props = {
  draft: ResolutionDraft
  busy: boolean
  resolutionFieldId: string
  onDismiss: () => void
}

export function DraftReview({ draft, busy, resolutionFieldId, onDismiss }: Props) {
  const [text, setText] = useState(draft.recommendedResolution)
  const [verified, setVerified] = useState(false)
  const [message, setMessage] = useState('')

  function transfer() {
    if (!verified || busy || !text.trim()) return
    const field = document.getElementById(resolutionFieldId)
    if (!(field instanceof HTMLTextAreaElement) || field.matches(':disabled')) {
      setMessage('Choose Resolved in Manage incident first. The incident must be in progress.')
      return
    }
    if (field.value) {
      setMessage('The resolution field already contains text. Your work was preserved.')
      return
    }
    field.value = text.trim()
    field.focus()
    onDismiss()
  }

  return <section className="panel ai-draft">
    <h4>Private draft for Admin review</h4>
    <p>Based on two general phrases. Verify every suggestion. This draft disappears on reload or incident changes.</p>
    {draft.safetyWarnings.length > 0 && <>
      <strong>Safety checks</strong>
      <ul>{draft.safetyWarnings.map((warning, i) => <li key={i}>{warning}</li>)}</ul>
    </>}
    <p><strong>Possible cause</strong> {draft.possibleRootCause}</p>
    <strong>Suggested troubleshooting</strong>
    <ol>{draft.troubleshootingSteps.map((step, i) => <li key={i}>{step}</li>)}</ol>
    <label>Draft resolution
      <textarea rows={5} maxLength={1500} value={text} disabled={busy} onChange={event => {
        setText(event.target.value); setVerified(false); setMessage('')
      }} />
    </label>
    <p>Edit this to describe what actually worked. Choose Resolved above, then transfer the text.
      Only Save changes publishes the resolution to the reporter.</p>
    <label className="ai-consent"><input type="checkbox" checked={verified} disabled={busy}
      onChange={event => setVerified(event.target.checked)} />I verified the fix and reviewed this text for the reporter.</label>
    <div className="ai-triage-actions">
      <button type="button" disabled={busy || !verified || !text.trim()} onClick={transfer}>Use reviewed text</button>
      <button type="button" disabled={busy} onClick={onDismiss}>Discard draft</button>
    </div>
    {message && <p role="status">{message}</p>}
  </section>
}
