# ReguPilot — Interactive Demo

A clickable demo of **ReguPilot**, an AI-assisted regulatory change and compliance management system, shown with sample data for a bank.

It runs entirely in the browser — no server or database needed — so it opens on any laptop, tablet or phone.

No sign-in needed: the demo opens already signed in as the Compliance Officer.

## What you can try

- **Alerts**: filter by severity, mark alerts read or dismissed, and open the change behind each alert.
- **Changes & Impact**: see old-vs-new comparisons and impact scores for regulatory changes.
- **Gaps**: run an AI gap analysis of a regulation against a policy, save gaps, and create linked tasks.
- **Tasks**: move tasks to In Progress or Completed. Completing a task marks its linked gaps as Remediated.
- **Policies**: edit a policy (older versions are kept), and accept or reject AI-proposed policy updates.
- **Regulations**: add a regulation from a URL or PDF and watch the agents respond. An impact alert, a compliance gap and an auto-assigned task appear within a few seconds.
- **Reports & Audit Trail**: charts, and the full response chain from regulation to change, alert, gap and task.

## How the demo works

The interface is the real application's frontend, unchanged. `mock-api.js` stands in for the Node.js/MySQL backend: it answers the same API calls from a snapshot of sample data, applying the same rules as the server.

The AI steps (GPT-4o-mini impact assessment, RAG gap analysis, PDF and web ingestion) are simulated with realistic results. Any changes you make are saved only in your own browser. Use **Reset demo** to start over.
