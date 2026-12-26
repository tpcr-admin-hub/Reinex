# Pictures of the user guide

The guide (`src/features/guide`, address `/guide`) shows real screens of an example farm. These scripts make the
farm on the local system, do on the screen what its people do (owner, office, instructor, parent), in the order in
which a farm meets the system, and take the pictures with the numbers of the steps.

Run it when a screen that the guide shows has changed. It needs the local Supabase, the API on 7071 and the site on
5173, and `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` of the local Supabase in the environment. From
`tests/automatic-tester`:

```
node guide/capture.mjs         # everything, about 5 minutes; the farm is removed at the end
node guide/capture.mjs 1 23    # everything, and the farm stays
node guide/capture.mjs 14      # one stage, on the farm that stayed
```

- `stages.mjs`: what each person does, and the pictures. `farm.mjs`: the owner's account, the children, the removal. `shoot.mjs`: the browser and the numbers.
- The output is `public/guide/*.webp` and `src/features/guide/pictures.json` (size, and how many numbers are on the picture). `src/features/guide/guide.test.js` checks that the text and the pictures fit.
- A stage that stops leaves a picture of each open browser in `local/guide/failed-*.png`.
- All names are invented. No identity number is typed: the children get short numbers straight in the database.
- The dates are of December 2026; the pictures of a later run show the same dates.
