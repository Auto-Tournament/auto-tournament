# Data API

`/api/data/v4` has the paths and field names of [FACEIT's Data API v4](https://docs.faceit.com/docs/data-api/data), so a stats site, overlay or bot written for FACEIT can read an Auto Tournament site instead. Change the base URL from `https://open.faceit.com/data/v4` to `https://<your site>/api/data/v4` and use a token from your site. Every endpoint is in [API-REFERENCE.md](API-REFERENCE.md).

```bash
curl -H "Authorization: Bearer <token>" "https://<your site>/api/data/v4/players?nickname=Nova"
```

The token is a read-only one (`API_TOKENS_READONLY`) or an admin one (`API_TOKENS`). Keep it on a server, not in a web page: scores are live, with no spectator delay.

## What is different from FACEIT

- `player_id` is the Steam ID 64, `match_id` is the match's slug, and a tournament has the same id under `/tournaments` and `/championships`.
- `faceit_elo` is this site's own rating and `skill_level` the level from 1 to 10 it falls in. Neither comes from FACEIT.
- `faceit_url` is the page on your site.
- There is one region, `global`, and one organizer, `auto-tournament`.
- Country, friends, memberships and the like are not kept here. They are there, but empty.
- There are no hubs, leagues or clans. Lists of them are empty and a single one is a 404.
- A statistic the game does not record is left out.
- A banned player shows by name only. A deleted player is a 404.

Times are unix seconds, except `from` and `to` on `/players/{id}/games/{game}/stats`, which are milliseconds like at FACEIT.

## What is added

What FACEIT has no field for is in an `auto_tournament` object: the live score, every map with its status, map bans, rating changes, KAST and our match rating.

| Path                            | What it gives                           |
| ------------------------------- | --------------------------------------- |
| `/players/{id}/matches/current` | The match a player is in, or plays next |
| `/matches?game=&type=&player=`  | Matches of every kind, newest first     |
