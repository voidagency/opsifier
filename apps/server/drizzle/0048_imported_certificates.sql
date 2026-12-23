CREATE TABLE imported_certificates (
	id text PRIMARY KEY NOT NULL,
	chain text NOT NULL,
	sealed_key text NOT NULL,
	names text NOT NULL,
	not_before integer NOT NULL,
	not_after integer NOT NULL,
	created_at integer NOT NULL,
	created_by text
);
