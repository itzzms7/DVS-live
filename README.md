<div align="center">

# DVS

### Decentralised E-Voting System

Full-stack voting platform · Blockchain · Applied cryptography

**[Live Demo](https://dvs-version-x-ts4l5m52ha-as.a.run.app/)** &nbsp;·&nbsp;
[Corporate GuideBook](docs/DVS_Corporate_GuideBook.pdf) &nbsp;·&nbsp;
[Project Presentation](docs/DVS_Project_Presentation.pptx)

[Android App](https://github.com/itzzms7/dvs-vote-app) &nbsp;·&nbsp;
[Web Voting Client](https://github.com/itzzms7/dvs-vote-web)

</div>

<br>

## Overview

DVS is a full-stack voting prototype. It assigns each voter a ballot and checks candidate totals against a blockchain tally.

**TypeScript · React · Express · PostgreSQL · Solidity**

Two voters from different constituencies see different candidates in a local election. If both sit on the same council, they see the same options in a council poll. DVS handles both cases with a single voter registry.

*The demo may go offline after the academic project ends. If it’s unavailable, explore the [vote flow](#vote-flow) or [run the portal locally](#run-locally).*

[Product previews](#application-previews) · [Architecture](#vote-flow) · [Implementation](#code-guide) · [Local setup](#run-locally) · [Roadmap](#roadmap)



<br>

---

## Application previews

<!-- Place the three screenshots in docs/screenshots/ before publishing. Use synthetic voter details. -->

### DVS Portal

![DVS administration portal](docs/screenshots/portal.png)

<sub>Event management, candidate rosters and election results.</sub>

<br>

### DVS Vote

<table>
  <tr>
    <td width="67%" align="center"><strong>Web interface</strong></td>
    <td width="33%" align="center"><strong>Android application</strong></td>
  </tr>
  <tr>
    <td align="center" valign="top"><img src="docs/screenshots/vote-web.png" alt="DVS Vote web interface" width="520"></td>
    <td align="center" valign="top"><img src="docs/screenshots/vote-app.png" alt="DVS Vote Android application" width="240"></td>
  </tr>
  <tr>
    <td align="center"><a href="https://github.com/itzzms7/dvs-vote-web">Web repository</a></td>
    <td align="center"><a href="https://github.com/itzzms7/dvs-vote-app">Android repository</a></td>
  </tr>
</table>

<br>

---

## Project documentation

| Resource | What it covers |
| --- | --- |
| [Corporate GuideBook (PDF)](docs/DVS_Corporate_GuideBook.pdf) | Visual guide to the ecosystem, user roles and voting workflows |
| [Project Presentation (PPTX)](docs/DVS_Project_Presentation.pptx) | Academic presentation, architecture and project demonstration |

<br>

---

## Ballot assignment

The Chief Official schedules events and assigns local officials.

| Event | Eligible voters | Who sets the choices |
| --- | --- | --- |
| Election | Voters in selected constituencies | Each local official adds candidates for their constituency |
| Poll, referendum or corporate vote | Members of selected groups, called cohorts | The Chief Official sets shared options during event creation |

> DVS opens the earliest eligible ballot the voter has yet to use. It skips events with no available choices, so an election waiting for local candidates won’t block a poll.

<br>

---

## Vote flow

This repository contains the administration portal, API and contracts. The separate Android and web clients use DVS Wallet to prepare ballots. The diagram shows the intended proof-based flow.

```mermaid
sequenceDiagram
    participant W as DVS Wallet
    participant A as Express API
    participant D as PostgreSQL
    participant C as Voting contract
    W->>A: Send voter ID and Firebase token
    A->>D: Check eligibility and load choices
    A-->>W: Return ballot and short-lived session
    W->>A: Register credential using session
    A->>C: Update Merkle root
    A->>D: Mark eligibility as used
    A-->>W: Return membership path
    W->>A: Submit proof and choice without voter token
    A->>C: Relay ballot for verification
    C-->>A: Return transaction receipt
    A->>D: Save ballot receipt
    A-->>W: Return receipt reference
```

### Why separate registration from voting?

The wallet uses the authenticated session to register a credential. It then submits a membership proof without the login token. Registration marks the voter’s eligibility as used, while only an accepted ballot increases the tally.

### Why compare individual counts?

A 6–4 split in PostgreSQL and a 5–5 split on the contract both total ten votes. Checking each candidate catches the discrepancy.

<br>

---

## Code guide

| Area | Implementation |
| --- | --- |
| Portal | [React event wizard](src/views/AdminScreenView.tsx) and [staff authentication](src/server/staffAuth.ts) with optional authenticator codes |
| API | [Express routes](server.ts) and [Firebase verification and ballot assignment](src/server/voterAuth.ts) |
| Storage | [PostgreSQL schema](src/db/schema.ts) and [Drizzle data access](src/server/store.ts) |
| Proofs | [Circom voting circuit](blocks/circuits/vote.circom) and [Merkle tree and Groth16 verification](src/server/zkpMerkle.ts) |
| Blockchain | [Solidity voting contract](blocks/contracts/EVoting.sol) and [ethers.js deployment, relay and reconciliation](src/server/blockchain.ts) |

<br>

---

## Run locally

**Prerequisites** — Node.js (24 recommended) and npm.

### Configuration

Copy [`.env.example`](.env.example) to `.env`. Set `DVS_SUPERUSER_USERNAME` and `DVS_SUPERUSER_PASSWORD`, then add a random `SESSION_SECRET`.

### Start the portal

```bash
npm install
npm run dev
```

Open [the portal](http://localhost:3000) or inspect [the health endpoint](http://localhost:3000/api/health).

### Storage and blockchain

With `SQL_HOST` blank, the server uses in-memory records and reports `"database": "fallback"`. For persistence, set `SQL_HOST`, `SQL_DB_NAME`, `SQL_USER` and `SQL_PASSWORD`.

The server attempts to start Hardhat on port `8545` with chain ID `31337`. A full voting demo also requires a DVS Vote client and matching Firebase Phone Authentication configuration.

<br>

---

## Current limitations

- **Privacy.** The ballot request omits the voter ID. The candidate ID remains public on the local chain.
- **Verification.** One operator controls the demo network. If a contract read fails, the server can reuse database counts. Independent verification requires a successful chain read.
- **Testing.** End-to-end proof submission still needs validation across the wallet, API and contract.

<br>

---

## Roadmap

### Organisation-specific accounts and roles

Introduce dedicated workspaces for businesses, colleges and societies, with independent membership, administration and voting policies.

### Full-stack scalability

Improve frontend responsiveness, concurrent API handling, proof-generation performance and transaction processing. Validate the complete system through large-scale load testing.

### Next-generation blockchain integration

Evaluate newer blockchain networks and architectures for contract execution, throughput, transaction finality and decentralisation.

### Security and reliability

Strengthen ballot privacy, conduct end-to-end tests and independent security reviews, and improve recovery from interrupted submissions.
