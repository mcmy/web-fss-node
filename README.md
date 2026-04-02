# web-fss-node

Node.js implementation of `web-fss`.

## Install

```bash
npm install
```

## Run

```bash
npm start
```

Equivalent CLI examples:

```bash
node ./bin/web-fss.js
node ./bin/web-fss.js 9000 -d /data/files
node ./bin/web-fss.js -b 127.0.0.1 --no-upload --show-hidden
```

## API

- `GET /.api/list?directory=/path/`
- `POST /.upload/check`
- `POST /.upload/init`
- `POST /.upload/chunk`
- `POST /.upload/delete`
- `DELETE /.upload/delete`
