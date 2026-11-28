# Security notes

- The iLink token is resolved at runtime from DSH credentials or the environment and is never stored in this package.
- Status and cursor files are written with mode `0600` in the configured data directory.
- Set `allowedUsers` to restrict who can drive the mirror. Otherwise the first accepted sender is remembered and used as the implicit owner.
- Do not run `dsh-im` against the same WeChat account at the same time; two pollers will fight over the cursor.
- This plugin never selects or changes a model. Model choice stays with the DSH user.
- Report security issues to **cfeivo@gmail.com**. Do not include tokens, user ids or private chat history.
