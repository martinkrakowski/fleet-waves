# Setup

Developer setup and CI reproduction for Fleet v2:

```bash
corepack enable                 # activate the pinned package manager (yarn@4.12.0)
yarn install --immutable        # install dependencies reproducibly from yarn.lock
yarn build                      # build every workspace in dependency order
```

`yarn build --filter=<pkg>...` builds one workspace and everything it depends on; `yarn workspace <pkg> build` runs only that package's own `build` script and does not build its dependencies, so their `dist/` can be stale; it is not used. See the README's Quick start paragraph.

The gate workflow in `.github/workflows/gate.yml` runs on every pull request and push to `main`:

```bash
yarn build
yarn typecheck
yarn lint
yarn lint:arch
yarn test
yarn sync:check
```

**Notes**

- CI reads the package-manager version from `package.json` (`packageManager`) via Corepack.
- The gate workflow is defined in `.github/workflows/gate.yml`.
- A conducted lane's pull request into `main` whose title ends in ` [train]` is a merge train candidate: its first run does only the quick jobs and reports `gate-withheld` instead of the required `gate`, so it cannot merge by itself. The full suites run once, on the commit that goes into `main`: on the train's batch pull request, or on the lane's own when it lands alone. To land one by hand, remove the suffix (that starts the full run) or choose "Re-run all jobs", and wait for `gate`. The conductor adds the suffix only when `FLEET_TRAIN_TITLE_CODE=1` is set on the operator host (unset means off) and a partner for the batch is in sight at that moment: another run past its reviews, or a pull request in the train's queue (`FLEET_TRAIN_STATE`, the train's state directory). Otherwise the full suites run at once.
