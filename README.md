# Domain redirects

Cloudflare Workers Builds deploys pushes to main to both production Workers.

| Domain          | Destination      |
| --------------- | ---------------- |
| vdustr.dev      | vdustr.github.io |
| blog.vdustr.dev | vdustr.dev/blog  |

Run `mise install`, `mise run install`, and `mise run check` to validate a change.
Use `mise run dev` to test locally at `http://dev.localhost:8787` or `http://blog.dev.localhost:8787`.

## License

The code is licensed under the [MIT License](./LICENSE), and the documentation is licensed under the [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/) license.
