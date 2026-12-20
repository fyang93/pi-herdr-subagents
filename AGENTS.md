Use [GOAL.md](GOAL.md) to evaluate project decisions. Apply the `bitter-lesson` skill when available. Test suggestions against the goal; do not override explicit constraints.

## Technical preferences

- Prefer TypeScript and run it directly with Bun. Fall back to Node.js only when Bun is unavailable, never to retry failed work.
- Keep the implementation simple. Avoid build steps and additional runtime dependencies where practical.
- Evaluate alternatives against the project goal. These preferences do not prescribe an architecture.
