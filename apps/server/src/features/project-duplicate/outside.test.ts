import { parseEnvText } from "@opsifier/contract";
import { describe, expect, it } from "vitest";
import { holdsData, isImageOfADatabase, namingAddresses, outsideDatabase, outsideStorage } from "./outside";

const said = (key: string | null, value: string) => outsideDatabase([{ key, value }]);
const saidOfAll = (variables: string, published: number[] = []) =>
  outsideDatabase(parseEnvText(variables), [], published);

describe("a database outside the project", () => {
  it.each([
    ["DB_HOST", "192.0.2.10"],
    ["DB_HOST", "192.0.2.10:3307"],
    ["DB_HOST", "'192.0.2.10'"],
    ["DB_HOST", "db.example.com."],
    ["DB_HOST", "host.docker.internal"],
    ["DB_HOST", "[2001:db8::5]:5432"],
    ["DB_HOST", "https://db.example.com"],
    ["DB_IP", "192.0.2.10"],
    ["WPDB_HOST", "192.0.2.10"],
    ["RDS_HOSTNAME", "shop.eu-west-3.rds.example.com"],
    ["MYSQL_HOST", "mysql.example.com"],
    ["MYSQL_MASTER", "192.0.2.10"],
    ["PGHOST", "db-1.internal"],
    ["SQL_HOST", "192.0.2.10"],
    ["DRUPAL_DATABASE_SERVER", "db.example.com"],
    ["DB_READ", "192.0.2.10"],
    ["REDIS_CLUSTER", "192.0.2.10:7000,192.0.2.11:7000"],
    ["CACHE_HOST", "192.0.2.10"],
    ["QUEUE_HOST", "queue.example.com"],
    ["GITEA__database__HOST", "192.0.2.10:3399"],
    ["REDIS_ENDPOINT", "cache.example.com:6379"],
    ["REDIS_HOSTS", "local:192.0.2.10:6399"],
    ["CASSANDRA_CONTACT_POINTS", "192.0.2.10,192.0.2.11"],
    ["PMA_HOSTS", "db,192.0.2.10"],
    ["ADMINER_DEFAULT_SERVER", "db.example.com"],
    ["ELASTICSEARCH_URL", "https://search.example.com"],
    ["NEXT_PUBLIC_SUPABASE_URL", "https://shop.supabase.example.com"],
    ["UPSTASH_REDIS_REST_URL", "https://shop.example.io"],
    ["KAFKA_BROKERS", "kafka.example.com:9092"],
    ["BOOTSTRAP_SERVERS", "kafka.example.com:9092"],
    ["DATABASE_URL", "postgresql://app:hunter2@db.example.com:5432/app?sslmode=require"],
    ["DATABASE_URL", "app:hunter2@192.0.2.10:3306/app"],
    ["DATABASE_URL", "libsql://shop.example.io"],
    ["DATABASE_URL", "https://shop.example.io"],
    ["DB_URL", "mysql://app:p@ss.w0rd@192.0.2.10/app"],
    ["STORE", "mongodb+srv://app:hunter2@cluster.example.net/app"],
    ["READERS", "redis://10.0.0.5:6379,10.0.0.6:6379/0"],
    ["MESSENGER_TRANSPORT_DSN", "amqp://app:hunter2@192.0.2.10/%2f/jobs"],
    ["SPRING_DATASOURCE_URL", "jdbc:mysql://192.0.2.10:3306/app"],
    ["JDBC", "jdbc:sqlserver://192.0.2.10\\SQLEXPRESS;databaseName=app"],
    ["JDBC", "jdbc:oracle:thin:@192.0.2.10:1599:XE"],
    ["JDBC", "jdbc:oracle:thin:app/hunter2@//db.example.com:1599/XE"],
    ["TNS", "(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=192.0.2.10)(PORT=1599))(CONNECT_DATA=(SID=XE)))"],
    ["CONNECTION", "mysql:host=192.0.2.10;port=3399"],
    ["CONNECTION", "host=192.0.2.10 dbname=app user=app"],
    ["CONNECTION", "app:hunter2@tcp(192.0.2.10:3399)/app?parseTime=true"],
    ["UPSTREAM", "tcp-connect:192.0.2.10:3306"],
    ["ConnectionStrings__Default", "Server=tcp:db.example.com,1433;Database=app;User Id=app"],
    ["ConnectionStrings__Default", "Data Source=192.0.2.10\\SQLEXPRESS;Initial Catalog=app"],
    ["DB_DSN", "Server=192.0.2.10;Port=3399"],
    ["DB_CONFIG", '{"host":"192.0.2.10","user":"app"}'],
    ["NODE_CONFIG", '{"db":{"host":"192.0.2.10"}}'],
    ["JAVA_OPTS", "-Xmx1g -Ddb.host=192.0.2.10"],
  ])("is seen in %s=%s", (key, value) => {
    expect(said(key, value)).toBe(key);
  });

  it.each([
    ["DB_HOST", "db"],
    ["DB_HOST", "shop_db"],
    ["DB_HOST", "shop-db:5432"],
    ["DB_HOST", "tasks.shop_db"],
    ["DB_HOST", "localhost"],
    ["DB_HOST", "localhost.localdomain"],
    ["DB_HOST", "127.0.0.1"],
    ["DB_HOST", "[::1]:5432"],
    ["DB_HOST", "localhost:/tmp/mysql.sock"],
    ["DB_HOST", "$(db.main.host)"],
    ["DATABASE_URL", "postgres://$(db.main.user):$(db.main.password)@$(db.main.host):5432/app"],
    ["DATABASE_URL", "mysql://app:p@ss.w0rd@db:3306/app"],
    ["DATABASE_URL", "sqlite:/app/data/app.db"],
    ["DATABASE_URL", "sqlite://app.db"],
    ["DATABASE_URL", "db.sqlite3"],
    ["DATABASE_URL", "app.db"],
    ["DATABASE_URL", "file:./dev.db"],
    ["DB_CONFIG", '{"host":"db","user":"app"}'],
    ["DB_CONNECTION_CLASS", "app.db.PooledConnection"],
    ["DB_SERVER_VERSION", "10.11"],
    ["DATABASE_SERVER_VERSION", "mariadb-10.11.6"],
    ["DB_CONN_TIMEOUT", "2.5"],
    ["DB_PASSWORD", "ab.cd:1234"],
    ["DB_USER", "app@example.com"],
    ["DB_MONITORING_IPS_ALLOWED", "192.0.2.10,192.0.2.11"],
    ["DB_ADMIN_URL", "https://pma.example.com"],
    ["DB_ALERT_EMAIL_ADDRESS", "dba@example.com"],
    ["CACHE_URL", "https://cdn.example.com"],
    ["CACHE_PREFIX", "shop.example.com"],
    ["MONGO_EXPRESS_URL", "https://mongo.example.com"],
    ["MONGO_REPLICA_SET", "rs0"],
    ["REDIS_HOSTS", "local:redis:6379"],
    ["CONNECTION", "app:hunter2@tcp(db:3306)/app"],
    ["JDBC", "jdbc:oracle:thin:@db:1521:XE"],
    ["MESSENGER_TRANSPORT_DSN", "doctrine://default?queue_name=async"],
    ["MAILER_DSN", "smtp://app:hunter2@mail.example.com:587"],
    ["MAIL_CONFIG", '{"host":"smtp.example.com","port":587}'],
    ["SMTP_HOST", "mail.example.com"],
    ["LDAP_URL", "ldap://192.0.2.10"],
    ["LISTEN", "0.0.0.0:3306"],
    ["LEGACY", "192.0.2.10:15433"],
    ["ORACLE_CLOUD_ENDPOINT", "https://cloud.example.com"],
    ["PGP_KEY_SERVER", "keys.example.com"],
    ["TMDB_API_URL", "https://api.example.org/3"],
    ["ELASTIC_APM_SERVER_URL", "https://apm.example.com"],
    ["API_URL", "https://api.example.com"],
    ["APP_URL", "https://web.example.com"],
  ])("is not seen in %s=%s", (key, value) => {
    expect(said(key, value)).toBeNull();
  });

  it.each([
    ["serve --api https://api.example.com --db mysql://app@192.0.2.10/app", true],
    ["odoo --db_host=192.0.2.10 --db_user odoo", true],
    ["start --db postgres --db-url-host db.example.com", true],
    ["mysql -h 192.0.2.10 app", true],
    ['sh -c "mysqldump -h192.0.2.10 app | gzip"', true],
    ["serve --api https://api.example.com --db mysql://app@db/app", false],
    ["odoo --db_host=db --smtp mail.example.com", false],
    ["mysqldump -h mail.example.com app", true],
    ["pg_dump --host=smtp.example.com app", true],
    ["mysqldump -u mailer -h mail.example.com app", true],
    ["mysqldump \\\n  -u mailer \\\n  -h mail.example.com app", true],
    ["mysql -h db app", false],
    ["run --server 192.0.2.10", false],
    ["ping 192.0.2.10", false],
  ])("is seen in the command %s: %s", (command, isSeen) => {
    expect(said(null, command)).toBe(isSeen ? "its command" : null);
  });

  it.each([
    ["/app/.env", "APP=1\nDB_HOST='192.0.2.10' # live\n", true],
    ["/app/.env", "HOST=192.0.2.10\nPORT=5432\n", true],
    ["/app/config.yml", "database:\n  host: 192.0.2.10\n  name: app\n", true],
    ["/app/db.php", "$db = new PDO('mysql:host=192.0.2.10;dbname=app');", true],
    ["/app/settings.php", "['database' => 'app', 'host' => '192.0.2.10', 'driver' => 'mysql']", true],
    ["/app/wp-config.php", "define('DB_NAME', 'app');\ndefine('DB_HOST', '192.0.2.10');", true],
    ["its script nightly", "#!/bin/sh\nmysqldump -h 192.0.2.10 app > /backup.sql", true],
    ["/app/.env", "DB_HOST=db\nAPI_URL=https://api.example.com\n", false],
    ["/app/settings.php", "['database' => 'app', 'host' => getenv('DB_HOST'), 'driver' => 'mysql']", false],
    [
      "/app/mail.php",
      "['database' => 'app', 'host' => 'db', 'port' => '3306'], ['host' => 'smtp.example.com']",
      false,
    ],
    ["/app/mail.yml", "database:\n  host: db\nmailer:\n  host: email-smtp.eu-west-1.amazonaws.com\n", false],
    ["/app/mail.yml", "database:\n  host: db\nmailer:\n  host: live.smtp.example.com\n", false],
    ["/app/mail.php", "'database' => ['host' => 'db'], 'mail' => ['host' => 'in-v3.mailjet.com']", false],
    ["/app/mail.yml", "database:\n  host: db-smtp.example.com\n", true],
    ["/app/mail.yml", "database:\n  host: mail-db.example.com\n", true],
    ["/app/mail.yml", "database:\n  host: mailjet.example.com\n", true],
    ["/app/all.yml", "database:\n  host: mail.example.com\nmailer:\n  host: smtp.example.com\n", true],
    ["/app/all.yml", "database:\n  host: db\nmailer:\n  host: mail.example.com\n", false],
    [
      "/app/all.yml",
      "database:\n  host: db\n  port: 3306\nmailer:\n  host: mail.example.com\n  port: 587\n",
      false,
    ],
    ["/app/.env", "APP_HOST=mail.example.com\nAPP_PORT=3306\n", true],
    ["/app/all.yml", "- host: mail.example.com\n  type: mysql\n- host: db\n", true],
    ["/app/all.yml", "- host: mail.example.com\n  type: smtp\n- host: db\n  type: mysql\n", false],
    // A user or a name that speaks of mail makes no mail server of a database.
    ["/app/a.php", "['driver' => 'mysql', 'username' => 'webmail', 'host' => 'mail.example.com']", true],
    ["/app/a.php", "['driver' => 'mysql', 'database' => 'mailing', 'host' => 'mail.example.com']", true],
    [
      "/app/a.php",
      "['prefix' => 'mail_', 'host' => 'mail.example.com', 'options' => [], 'driver' => 'mysql']",
      true,
    ],
    ["/app/all.yml", "database:\n  driver: mysql\n  user: webmail\n  host: mail.example.com\n", true],
    ["/app/all.yml", "- driver: mysql\n  on:\n    - eu\n  user: webmail\n  host: mail.example.com\n", true],
    ["/app/all.ini", "[database]\ndriver = mysql\nuser = webmail\nhost = mail.example.com\n", true],
    ["/app/all.ini", "[database]\ndriver = mysql\nhost = db\n[mail]\nhost = mail.example.com\n", false],
    ["/app/all.conf", "driver = mysql\nhost = db\n\n# Mail\nhost = mail.example.com\n", false],
    [
      "/app/a.js",
      "{ db: { dialect: 'mysql', host: 'db' }, mail: { host: 'mail.example.com', ssl: {} } }",
      false,
    ],
    ["/etc/nginx.conf", "server {\n server_name web.example.com;\n proxy_pass http://192.0.2.10;\n}", false],
    ["/etc/mysql/custom.cnf", "[mysqld]\nbind-address = 0.0.0.0\nport = 3306\n", false],
  ])("is seen in %s, holding %j: %s", (label, text, isSeen) => {
    expect(outsideDatabase([], [{ label, text }])).toBe(isSeen ? label : null);
  });

  it("is seen by the port that goes with a host, whatever they are called", () => {
    expect(saidOfAll("LEGACY_HOST=192.0.2.10\nLEGACY_PORT=1521")).toBe("LEGACY_HOST");
    expect(saidOfAll("HOST=192.0.2.10\nPORT=5432")).toBe("HOST");
    expect(saidOfAll("API_HOST=api.example.com\nHOST=db\nPORT=5432")).toBeNull();
    expect(saidOfAll("SMTP_HOST=mail.example.com\nSMTP_PORT=587\nDB_HOST=db\nDB_PORT=3306")).toBeNull();
  });

  it.each([
    "mail-prod.c9akciq32.eu-west-1.rds.amazonaws.com",
    "app-smtp-prod.c9akciq32.eu-west-1.rds.amazonaws.com",
    "mail.cluster-c9akciq32.eu-west-1.docdb.amazonaws.com",
    "mail-cache.x1y2z3.0001.euw1.cache.amazonaws.com",
    "mail-prod.a.aivencloud.com",
    "mail.example.com",
  ])("is seen at %s, which is no mail server for all that", (host) => {
    const settings = `['driver' => 'mysql', 'database' => 'shop', 'host' => '${host}', 'port' => 3306]`;
    expect(outsideDatabase([], [{ label: "/app/settings.php", text: settings }])).toBe("/app/settings.php");
    expect(saidOfAll(`APP_HOST=${host}\nAPP_PORT=3306`)).toBe("APP_HOST");
    expect(said("DB_HOST", host)).toBe("DB_HOST");
  });

  it("is seen by a port that one of the project's is reached on through the server", () => {
    expect(saidOfAll("LEGACY=192.0.2.10:15433")).toBeNull();
    expect(saidOfAll("LEGACY=192.0.2.10:15433", [15433])).toBe("LEGACY");
    expect(saidOfAll("LEGACY_HOST=192.0.2.10\nLEGACY_PORT=15433", [15433])).toBe("LEGACY_HOST");
  });

  it("is told by a name, and by nothing that a file may have in place of one", () => {
    expect(said("DB_PASSWORD: hunter2 DB_HOST", "192.0.2.10")).toBe("one of its variables");
  });
});

it.each([
  [{ S3_ENDPOINT_URL: "https://s3.example.com", S3_BUCKET: "shop" }, ["S3_ENDPOINT_URL"]],
  [{ S3_ENDPOINT: "http://minio:9000", S3_BUCKET: "shop" }, []],
  [{ AWS_BUCKET: "shop", AWS_REGION: "eu-west-3" }, ["AWS_BUCKET"]],
  [{ AWS_BUCKET: "", LOCAL_STORAGE_PATH: "/data" }, []],
])("says where files are kept out of the project, as in %o", (variables, names) => {
  expect(outsideStorage(Object.entries(variables).map(([key, value]) => ({ key, value })))).toEqual(names);
});

it.each([
  ["/srv/shop", true],
  ["/var/lib/shop/", true],
  ["/var/run/mysqld/mysqld.sock", true],
  ["/run/postgresql", true],
  ["/", false],
  ["/etc/localtime", false],
  ["/sys/", false],
  ["/lib/modules", false],
  ["/var/log", false],
  ["/var/run/docker.sock", false],
  ["/srv/app.sock", false],
])("tells the folders of the server that hold data: %s, %s", (path, isData) => {
  expect(holdsData(path)).toBe(isData);
});

it.each([
  ["mysql:8.4", true],
  ["registry.example.com/shop/redis", true],
  ["bitnami/postgresql:16", true],
  ["registry.example.com:5000/mysql@sha256:abc", true],
  ["nginx:alpine", false],
  ["redis/web:1", false],
  ["phpmyadmin:5", false],
  ["mongo-express", false],
  ["prom/mysqld-exporter", false],
])("tells the images of databases by their names: %s, %s", (image, isDatabase) => {
  expect(isImageOfADatabase(image)).toBe(isDatabase);
});

// A pattern that starts again at every letter would keep the whole server waiting.
it.each([
  "a",
  "a.",
  "a@",
  "1mysql",
  "mysql:",
  ";host ",
  "host=a.b ",
  "-h a.b ",
  "dbname =",
  "x://y ",
  "jdbc:oracle:thin:",
  "@tcp(",
  "--a ",
  "-a=",
  "1.1.1.1 ",
  "a.b:3306 ",
  "X_HOST=a.b\n",
  "host=mail.a.b\n",
  "{host: mail.a.b, mysql: ",
  "[",
])("reads the longest value there can be in no time, full of %j", (piece) => {
  const value = piece.repeat((128 * 1024) / piece.length);
  const began = performance.now();

  for (const key of ["DB_URL", null]) {
    outsideDatabase([{ key, value }], [{ label: "/app/.env", text: `A=${value}` }]);
  }
  outsideStorage([{ key: "S3_URL", value }]);

  expect(performance.now() - began).toBeLessThan(2_000);
});

it("finds the variables that hold an address of the project, however they spell it", () => {
  const addresses = new Set(["web.example.com", "api.example.com"]);
  const mentions = [
    { key: "APP_URL", value: "https://Web.example.com/en" },
    { key: "TRUSTED_HOSTS", value: "^web\\.example\\.com$" },
    { key: "ALLOWED", value: "other.example.com,api.example.com:8443" },
    { key: "APP_URL", value: "https://web.example.com" },
    { key: "MAIL_FROM", value: "shop@example.com" },
    { key: "CDN", value: "https://cdn.web.example.com" },
    { key: null, value: "https://web.example.com" },
  ];

  expect(namingAddresses(mentions, addresses)).toEqual(["APP_URL", "TRUSTED_HOSTS", "ALLOWED"]);
});
