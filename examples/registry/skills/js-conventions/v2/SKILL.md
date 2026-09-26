---
name: js-conventions
description: Conventions for writing JavaScript in this repository. Use when adding or changing JavaScript functions.
---

# JavaScript conventions

- Every exported function has a JSDoc block: one-line summary, `@param {type} name` for each
  parameter and `@returns {type}` — mirror the JSDoc of neighbouring functions.
- Match the existing module style (ES modules, named exports, `const` arrow functions or
  function declarations — whichever the file already uses).
- Keep functions pure; no dependencies.
- Run the existing tests (`node --test`) before finishing.
