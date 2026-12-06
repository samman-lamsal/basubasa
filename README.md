# Basubasa

**A calm, text-first social app with a real anonymous space.** 18+ only, built solo.

> **Status: archived.** Basubasa ran publicly at basubasa.com in November 2026 and was shut down on December 1, 2026. It was a passion project. This repository is a portfolio snapshot of the source code, so you can see how it was built.

![Home feed](docs/screenshots/feed.png)

## The idea

Most social apps reward the loudest, most polished posts. Basubasa tried the opposite:

- **Words first.** A text-first feed, not an influencer race.
- **A real anonymous space.** You post from a separate anonymous account. Other users never see who is behind it, but the post is still moderated and still follows the law.
- **Safety before reach.** Every uploaded photo is checked automatically, and post photos are reviewed by a person before anyone else sees them.
- **Posts that can fade.** Choose to keep a post for 24 hours, 7 days, 30 days or forever.
- **8 languages.** English, Hindi, Malay, Filipino, Japanese, Korean, Simplified Chinese and French.

| Anonymous post | Writing a post | Mobile |
|---|---|---|
| ![Anonymous post](docs/screenshots/anon_view.png) | ![Composer](docs/screenshots/compose.png) | ![Mobile](docs/screenshots/mobile.png) |

![Japanese interface](docs/screenshots/language.png)

*All screenshots use synthetic demo accounts from a local test lab. No real users are shown.*

## What's inside

| Area | Highlights |
|---|---|
| **Frontend** (`frontend/`) | React 19, TypeScript, Vite, TanStack Query, React Router. Light and dark themes, a mobile layout with bottom navigation, and its own small i18n system (`t()` / `tr()`, 486 strings per language). |
| **Backend** (`backend/`) | Node.js and Express 5 with PostgreSQL 18 (73 migrations), Zod validation, Helmet, rate limits, bcrypt and JWT sessions. |
| **Media safety** | Photos stay private until they are cleared. An AI content check plus specialised child-safety hash matching. Fail-closed by design: if a check errors, the photo stays hidden. |
| **Moderation** | A moderator queue for reports, media review and appeals. Every decision records a statement of reasons. Users can see decisions about their content and appeal them. |
| **Anonymity** | Anonymous accounts are separate accounts. The link to the real account exists only on the server, is never sent to other users, and lets moderation, bans and rate limits work as normal. |
| **Legal and compliance** | Terms, privacy policy, community guidelines, a child-safety policy, copyright, data rights (export and deletion), cookies and a law-enforcement policy (`legal_drafts_v1/`). The code was built to match them. There's also a public illegal-content notice form. |
| **Tests** | About 350 test files covering security, privacy and abuse cases (`tests/`, `backend/tests/`). |

## Security and privacy decisions I'm proud of

- **Fail closed everywhere.** Media is hidden until every safety check passes. A provider error never publishes anything.
- **Data minimisation.** Third-party safety services only send back "match" or "no match". Their detailed results are never stored.
- **Privacy-preserving bot protection** on sign-up and report forms, with no tracking pixels and no ad tracking.
- **18+ worldwide** with an age gate, and a careful country-by-country launch after checking local laws.
- **Runtime floor.** The API refuses to start on a Node.js version with known security issues.

## Running it

This is an archived snapshot, not a ready-to-deploy product. Running it needs PostgreSQL 18, the migrations in `backend/migrations`, and provider keys (email, media safety, bot protection), none of which are included. The frontend alone runs with:

```bash
cd frontend
npm install
npm run dev
```

## About

Built by **Samman Lamsal** (MASARP STUDIO), aged 18, as a solo project: design, frontend, backend, moderation tools and the legal side.

## Licence

Open source under the [MIT License](LICENSE). You can use, change and share the code freely, including commercially, as long as you keep the copyright notice.

The MIT licence covers the code. It does not let you use the Basubasa name or logo, or the basubasa.com domain. The legal documents in `legal_drafts_v1/` were written for Basubasa and are not legal advice. If you reuse them, have them checked for your own service and country.
