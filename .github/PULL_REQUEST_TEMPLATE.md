## Summary

What changed and why. Include the `future.md` ID it traces to (repo rule), e.g. `PUB-01`.

## Changes

-
-

## Verification (paste actual results)

- [ ] `node scripts/check_extension.mjs`
- [ ] `python scripts/check_docker.py`
- [ ] `python scripts/check_env_template.py`
- [ ] Backend: `cd backend && python -m pytest -q`
- [ ] Frontend: `npm run lint && npm test && npm run build`
- [ ] Live check (browser / curl) against: native `:5175`/`:8003` · Docker dev `:5176`/`:8004` · prod `:3002` (delete unneeded)

## Checklist

- [ ] No secrets, `.env` contents, or corpus data in the diff
- [ ] Docs updated (`README.md` / relevant guide) and `tracker.md` logged
- [ ] New config keys added to `.env.example` and verified against `Settings`
- [ ] Port rule respected: never kill to free a port — increment; loopback binds only
- [ ] Frozen branches untouched (`project`, `arena/01a0ee22-browser`, `imported/arena-01a0ee22-browser`); work is on `browser-intelligent`
