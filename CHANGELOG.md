# Changelog

All notable changes to Peregrine are documented here.
Versioning follows [Semantic Versioning](https://semver.org/): `MAJOR.MINOR.PATCH`.

## [1.4.1] - 2026-12-09
### Changed
- Moved per-family Lifelist Seen / Unseen toggles into compact icon-only eye buttons right next to each family's species count (shown only when that family is expanded), keeping the labeled **Seen** / **Unseen** buttons at the top.

## [1.4.0] - 2026-12-09
### Changed
- Country and state/province eBird species lists (`product/spplist/`) and region metadata (`ref/region/list/`, `ref/region/info/`) are now cached persistently on disk so they don't repeatedly re-ping eBird; uncached regions still pull locally on demand.
- Added a **↻ Update** button on the Heatmap bar (and `?refresh=1` server support) to manually refresh cached species lists from eBird, along with local cache date status.

## [1.3.0] - 2026-12-09
### Added
- Open-eye (**Seen**) and closed-eye (**Unseen**) toggle buttons both at the top of the Lifelist tab and inside each expanded bird family.
- Clickable possible-lifer counts on the Heatmap (**Top countries / regions** pills, state/province map popups, and the country header count pill) that open that region's species and possible-lifers list in the right panel, grouped by family with **Lifers only**, **★ Starred only**, search, and target starring.

## [1.2.0] - 2026-12-07
### Added
- **Lifer Heatmap** (`Map | Checklist | Heatmap`): world country choropleth shaded by possible lifer count or `%` of species, with click-to-drill-down into states/provinces (`subnational1`), 30-day cached eBird species lists, 90-day cached map boundaries, live progress with Pause/Resume, **★ Starred only** filtering, party breakdown tooltips, and a **Top countries / regions** list.
- Per-family **Not Seen** checkbox inside expanded Lifelist families to reveal unseen species inline alongside seen species.
- Version tracking (`VERSION`, `CHANGELOG.md`, `/api/settings` version field, and UI version badge).

## [1.1.0] - 2026-12-03
### Added
- **Lifelist tab** after Party showing all world bird families in taxonomic order with `seen / total` counts and links to eBird species pages.
- Multi-person party checkboxes on the Lifelist tab to combine selected life lists.
- **Star families and species** on the Lifelist tab to prioritize them as targets across Location, Trip List, and Best Hotspots.
- **Seen**, **Not Seen** (default unchecked), and **★ Starred only** filters on the Lifelist tab.

## [1.0.0] - 2026-11-23
### Added
- Trip itinerary planner with interactive Leaflet map, drag-to-reorder stops, route import (Google Maps, place lists, tour itineraries, GPX/KML/KMZ), and multiple map styles.
- Historical eBird likelihood sampling per stop, Best Hotspots planner (distance or OSRM drive time), and multi-person Birding Party lifer tracking.
- Full Trip Checklist view in taxonomic order with status codes, Wikidata IUCN Red List badges, manual species addition, and CSV export.
- Docker support with automated multi-arch builds to GHCR.
