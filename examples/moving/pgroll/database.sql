--
-- PostgreSQL database dump
--



-- Dumped from database version 16.15
-- Dumped by pg_dump version 16.15

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: pgroll; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA pgroll;


--
-- Name: public_03_order_total; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA public_03_order_total;


--
-- Name: find_version_schema(name, integer); Type: FUNCTION; Schema: pgroll; Owner: -
--

CREATE FUNCTION pgroll.find_version_schema(p_schema_name name, p_depth integer DEFAULT 0) RETURNS text
    LANGUAGE sql STABLE
    AS $$
    WITH RECURSIVE ancestors AS (
        SELECT
            name,
            COALESCE(migration ->> 'version_schema', name) AS version_schema,
            schema,
            parent,
            0 AS depth
        FROM
            "pgroll".migrations
        WHERE
            name = "pgroll".latest_migration (p_schema_name)
            AND SCHEMA = p_schema_name
        UNION ALL
        SELECT
            m.name,
            COALESCE(m.migration ->> 'version_schema', m.name) AS version_schema,
            m.schema,
            m.parent,
            a.depth + 1
        FROM
            "pgroll".migrations m
            JOIN ancestors a ON m.name = a.parent
                AND m.schema = a.schema
)
        SELECT
            a.version_schema
        FROM
            ancestors a
    WHERE
        EXISTS (
            SELECT
                1
            FROM
                information_schema.schemata s
            WHERE
                s.schema_name = p_schema_name || '_' || a.version_schema)
    ORDER BY
        a.depth ASC OFFSET p_depth
    LIMIT 1;
$$;


--
-- Name: is_active_migration_period(name); Type: FUNCTION; Schema: pgroll; Owner: -
--

CREATE FUNCTION pgroll.is_active_migration_period(schemaname name) RETURNS boolean
    LANGUAGE sql STABLE
    AS $$
    SELECT
        EXISTS (
            SELECT
                1
            FROM
                "pgroll".migrations
            WHERE
                SCHEMA = schemaname
                AND done = FALSE)
$$;


--
-- Name: latest_migration(name); Type: FUNCTION; Schema: pgroll; Owner: -
--

CREATE FUNCTION pgroll.latest_migration(schemaname name) RETURNS text
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pgroll', 'pg_catalog', 'pg_temp'
    AS $$
    SELECT
        p.name
    FROM
        "pgroll".migrations p
    WHERE
        NOT EXISTS (
            SELECT
                1
            FROM
                "pgroll".migrations c
            WHERE
                SCHEMA = schemaname
                AND c.parent = p.name)
        AND SCHEMA = schemaname
$$;


--
-- Name: latest_version(name); Type: FUNCTION; Schema: pgroll; Owner: -
--

CREATE FUNCTION pgroll.latest_version(schemaname name) RETURNS text
    LANGUAGE sql STABLE
    AS $$
    SELECT
        "pgroll".find_version_schema (schemaname, 0);
$$;


--
-- Name: previous_migration(name); Type: FUNCTION; Schema: pgroll; Owner: -
--

CREATE FUNCTION pgroll.previous_migration(schemaname name) RETURNS text
    LANGUAGE sql
    AS $$
    SELECT
        parent
    FROM
        "pgroll".migrations
    WHERE
        SCHEMA = schemaname
        AND name = "pgroll".latest_migration (schemaname);
$$;


--
-- Name: previous_version(name); Type: FUNCTION; Schema: pgroll; Owner: -
--

CREATE FUNCTION pgroll.previous_version(schemaname name) RETURNS text
    LANGUAGE sql STABLE
    AS $$
    SELECT
        "pgroll".find_version_schema (schemaname, 1);
$$;


--
-- Name: raw_migration(); Type: FUNCTION; Schema: pgroll; Owner: -
--

CREATE FUNCTION pgroll.raw_migration() RETURNS event_trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pgroll', 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
    schemaname text;
    migration_id text;
BEGIN
    -- Ignore schema changes made by pgroll
    IF (pg_catalog.current_setting('pgroll.no_inferred_migrations', TRUE) = 'TRUE') THEN
        RETURN;
    END IF;
    IF tg_event = 'sql_drop' AND tg_tag = 'DROP SCHEMA' THEN
        -- Take the schema name from the drop schema command
        SELECT
            object_identity
        INTO
            schemaname
        FROM
            pg_event_trigger_dropped_objects ();
    ELSIF tg_event = 'sql_drop'
            AND tg_tag != 'ALTER TABLE' THEN
            -- Guess the schema from drop commands
            SELECT
                schema_name
            INTO
                schemaname
            FROM
                pg_catalog.pg_event_trigger_dropped_objects ()
            WHERE
                schema_name IS NOT NULL;
    ELSIF tg_event = 'ddl_command_end' THEN
        -- Guess the schema from ddl commands, ignore migrations that touch several schemas
        IF (
            SELECT
                pg_catalog.count(DISTINCT schema_name)
            FROM
                pg_catalog.pg_event_trigger_ddl_commands ()
            WHERE
                schema_name IS NOT NULL) > 1 THEN
            RETURN;
        END IF;
        IF tg_tag = 'CREATE SCHEMA' THEN
            SELECT
                object_identity
            INTO
                schemaname
            FROM
                pg_event_trigger_ddl_commands ();
        ELSE
            SELECT
                schema_name
            INTO
                schemaname
            FROM
                pg_catalog.pg_event_trigger_ddl_commands ()
            WHERE
                schema_name IS NOT NULL;
        END IF;
    END IF;
    IF schemaname IS NULL THEN
        RETURN;
    END IF;
    -- Ignore migrations done during a migration period
    IF "pgroll".is_active_migration_period (schemaname) THEN
        RETURN;
    END IF;
    -- Remove any duplicate inferred migrations with the same timestamp for this
    -- schema. We assume such migrations are multi-statement batched migrations
    -- and we are only interested in the last one in the batch.
    DELETE FROM "pgroll".migrations
    WHERE SCHEMA = schemaname
        AND created_at = CURRENT_TIMESTAMP
        AND migration_type = 'inferred'
        AND migration -> 'operations' -> 0 -> 'sql' ->> 'up' = current_query();
    -- Someone did a schema change without pgroll, include it in the history
    -- Get the latest non-inferred migration name with microsecond timestamp for ordering
    WITH latest_non_inferred AS (
        SELECT
            name
        FROM
            "pgroll".migrations
        WHERE
            SCHEMA = schemaname
            AND migration_type != 'inferred'
        ORDER BY
            created_at DESC
        LIMIT 1
)
SELECT
INTO
    migration_id CASE WHEN EXISTS (
        SELECT
            1
        FROM
            latest_non_inferred) THEN
        pg_catalog.format('%s_%s', (
                SELECT
                    name
                FROM latest_non_inferred), pg_catalog.to_char(pg_catalog.clock_timestamp(), 'YYYYMMDDHH24MISSUS'))
    ELSE
        pg_catalog.format('00000_initial_%s', pg_catalog.to_char(pg_catalog.clock_timestamp(), 'YYYYMMDDHH24MISSUS'))
    END;
    INSERT INTO "pgroll".migrations (schema, name, migration, resulting_schema, done, parent, migration_type, created_at, updated_at)
        VALUES (schemaname, migration_id, pg_catalog.json_build_object('version_schema', 'sql_' || substring(md5(random()::text), 1, 8), 'operations', (
                SELECT
                    pg_catalog.json_agg(pg_catalog.json_build_object('sql', pg_catalog.json_build_object('up', pg_catalog.current_query()))))),
            "pgroll".read_schema (schemaname),
            TRUE,
            "pgroll".latest_migration (schemaname),
            'inferred',
            statement_timestamp(),
            statement_timestamp());
END;
$$;


--
-- Name: read_schema(text); Type: FUNCTION; Schema: pgroll; Owner: -
--

CREATE FUNCTION pgroll.read_schema(schemaname text) RETURNS jsonb
    LANGUAGE plpgsql
    AS $$
DECLARE
    tables jsonb;
BEGIN
    SELECT
        json_build_object('name', schemaname, 'tables', (
                SELECT
                    COALESCE(json_object_agg(t.relname, jsonb_strip_nulls (jsonb_build_object('name', t.relname, 'oid', t.oid, 'comment', descr.description, 'columns', (
                                        SELECT
                                            json_object_agg(name, c)
                                    FROM (
                                        SELECT
                                            attr.attname AS name, CASE WHEN attr.attgenerated = '' THEN
                                                pg_get_expr(def.adbin, def.adrelid)
                                            ELSE
                                                NULL
                                            END AS default, NOT (attr.attnotnull
                                                OR tp.typtype = 'd'
                                                AND tp.typnotnull) AS nullable, CASE WHEN 'character varying'::regtype = ANY (ARRAY[attr.atttypid, tp.typelem]) THEN
                                            REPLACE(format_type(attr.atttypid, attr.atttypmod), 'character varying', 'varchar')
                                        WHEN 'timestamp with time zone'::regtype = ANY (ARRAY[attr.atttypid, tp.typelem]) THEN
                                            REPLACE(format_type(attr.atttypid, attr.atttypmod), 'timestamp with time zone', 'timestamptz')
                                        ELSE
                                            format_type(attr.atttypid, attr.atttypmod)
                                        END AS type, descr.description AS comment, (EXISTS (
                                                SELECT
                                                    1
                                                FROM pg_constraint
                                            WHERE
                                                conrelid = attr.attrelid
                                                AND ARRAY[attr.attnum::int] @> conkey::int[]
                                                AND contype = 'u')
                                        OR EXISTS (
                                            SELECT
                                                1
                                            FROM pg_index
                                            JOIN pg_class ON pg_class.oid = pg_index.indexrelid
                                        WHERE
                                            indrelid = attr.attrelid
                                            AND indisunique
                                            AND ARRAY[attr.attnum::int] @> pg_index.indkey::int[])) AS unique, (
                                    SELECT
                                        array_agg(e.enumlabel ORDER BY e.enumsortorder)
                                    FROM pg_enum AS e
                                WHERE
                                    e.enumtypid = tp.oid) AS enumValues, CASE WHEN tp.typtype = 'b' THEN
                                    'base'
                                WHEN tp.typtype = 'c' THEN
                                    'composite'
                                WHEN tp.typtype = 'd' THEN
                                    'domain'
                                WHEN tp.typtype = 'e' THEN
                                    'enum'
                                WHEN tp.typtype = 'p' THEN
                                    'pseudo'
                                WHEN tp.typtype = 'r' THEN
                                    'range'
                                WHEN tp.typtype = 'm' THEN
                                    'multirange'
                                END AS postgresType FROM pg_attribute AS attr
                                INNER JOIN pg_type AS tp ON attr.atttypid = tp.oid
                                LEFT JOIN pg_attrdef AS def ON attr.attrelid = def.adrelid
                                    AND attr.attnum = def.adnum
                            LEFT JOIN pg_description AS descr ON attr.attrelid = descr.objoid
                                AND attr.attnum = descr.objsubid
                        WHERE
                            attr.attnum > 0
                            AND NOT attr.attisdropped
                            AND attr.attrelid = t.oid ORDER BY attr.attnum) c), 'primaryKey', (
                        SELECT
                            json_agg(pg_attribute.attname) AS primary_key_columns
                        FROM pg_index, pg_attribute
                    WHERE
                        indrelid = t.oid
                        AND nspname = schemaname
                        AND pg_attribute.attrelid = t.oid
                        AND pg_attribute.attnum = ANY (pg_index.indkey)
                        AND indisprimary), 'indexes', (
                        SELECT
                            json_object_agg(ix_details.name, json_build_object('name', ix_details.name, 'unique', ix_details.indisunique, 'exclusion', ix_details.indisexclusion, 'columns', ix_details.columns, 'predicate', ix_details.predicate, 'method', ix_details.method, 'definition', ix_details.definition))
                    FROM (
                        SELECT
                            replace(reverse(split_part(reverse(pi.indexrelid::regclass::text), '.', 1)), '"', '') AS name, pi.indisunique, pi.indisexclusion, array_agg(a.attname) AS columns, pg_get_expr(pi.indpred, t.oid) AS predicate, am.amname AS method, pg_get_indexdef(pi.indexrelid) AS definition
                        FROM pg_index pi
                        JOIN pg_attribute a ON a.attrelid = pi.indrelid
                            AND a.attnum = ANY (pi.indkey)
                        JOIN pg_class cls ON cls.oid = pi.indexrelid
                        JOIN pg_am am ON am.oid = cls.relam
                        WHERE
                            indrelid = t.oid::regclass GROUP BY pi.indexrelid, pi.indisunique, pi.indpred, am.amname) AS ix_details), 'checkConstraints', (
                SELECT
                    json_object_agg(cc_details.conname, json_build_object('name', cc_details.conname, 'columns', cc_details.columns, 'definition', cc_details.definition, 'noInherit', cc_details.connoinherit))
                FROM (
                    SELECT
                        cc_constraint.conname, array_agg(cc_attr.attname ORDER BY cc_constraint.conkey::int[]) AS columns, pg_get_constraintdef(cc_constraint.oid) AS definition, cc_constraint.connoinherit FROM pg_constraint AS cc_constraint
                    INNER JOIN pg_attribute cc_attr ON cc_attr.attrelid = cc_constraint.conrelid
                        AND cc_attr.attnum = ANY (cc_constraint.conkey)
                    WHERE
                        cc_constraint.conrelid = t.oid
                        AND cc_constraint.contype = 'c' GROUP BY cc_constraint.oid, cc_constraint.conname) AS cc_details), 'uniqueConstraints', (
                    SELECT
                        json_object_agg(uc_details.conname, json_build_object('name', uc_details.conname, 'columns', uc_details.columns))
                    FROM (
                        SELECT
                            uc_constraint.conname, array_agg(uc_attr.attname ORDER BY uc_constraint.conkey::int[]) AS columns, pg_get_constraintdef(uc_constraint.oid) AS definition FROM pg_constraint AS uc_constraint
                        INNER JOIN pg_attribute uc_attr ON uc_attr.attrelid = uc_constraint.conrelid
                            AND uc_attr.attnum = ANY (uc_constraint.conkey)
                        WHERE
                            uc_constraint.conrelid = t.oid
                            AND uc_constraint.contype = 'u' GROUP BY uc_constraint.oid, uc_constraint.conname) AS uc_details), 'excludeConstraints', (
                        SELECT
                            json_object_agg(xc_details.conname, json_build_object('name', xc_details.conname, 'columns', xc_details.columns, 'definition', xc_details.definition, 'predicate', xc_details.predicate, 'method', xc_details.method))
                        FROM (
                            SELECT
                                xc_constraint.conname, array_agg(xc_attr.attname ORDER BY xc_constraint.conkey::int[]) AS columns, pg_get_expr(pi.indpred, t.oid) AS predicate, am.amname AS method, pg_get_constraintdef(xc_constraint.oid) AS definition FROM pg_constraint AS xc_constraint
                            INNER JOIN pg_attribute xc_attr ON xc_attr.attrelid = xc_constraint.conrelid
                                AND xc_attr.attnum = ANY (xc_constraint.conkey)
                            JOIN pg_index pi ON pi.indexrelid = xc_constraint.conindid
                            JOIN pg_class cls ON cls.oid = pi.indexrelid
                            JOIN pg_am am ON am.oid = cls.relam
                            WHERE
                                xc_constraint.conrelid = t.oid
                                AND xc_constraint.contype = 'x' GROUP BY xc_constraint.oid, xc_constraint.conname, pi.indpred, pi.indexrelid, am.amname) AS xc_details), 'foreignKeys', (
                            SELECT
                                json_object_agg(fk_details.conname, json_build_object('name', fk_details.conname, 'columns', fk_details.columns, 'referencedTable', fk_details.referencedTable, 'referencedColumns', fk_details.referencedColumns, 'matchType', fk_details.matchType, 'onDelete', fk_details.onDelete, 'onUpdate', fk_details.onUpdate))
                            FROM (
                                SELECT
                                    fk_info.conname AS conname, fk_info.columns AS columns, fk_info.relname AS referencedTable, array_agg(ref_attr.attname ORDER BY ref_attr.attname) AS referencedColumns, CASE WHEN fk_info.confmatchtype = 'f' THEN
                                    'FULL'
                                WHEN fk_info.confmatchtype = 'p' THEN
                                    'PARTIAL'
                                WHEN fk_info.confmatchtype = 's' THEN
                                    'SIMPLE'
                                END AS matchType, CASE WHEN fk_info.confdeltype = 'a' THEN
                                    'NO ACTION'
                                WHEN fk_info.confdeltype = 'r' THEN
                                    'RESTRICT'
                                WHEN fk_info.confdeltype = 'c' THEN
                                    'CASCADE'
                                WHEN fk_info.confdeltype = 'd' THEN
                                    'SET DEFAULT'
                                WHEN fk_info.confdeltype = 'n' THEN
                                    'SET NULL'
                                END AS onDelete, CASE WHEN fk_info.confupdtype = 'a' THEN
                                    'NO ACTION'
                                WHEN fk_info.confupdtype = 'r' THEN
                                    'RESTRICT'
                                WHEN fk_info.confupdtype = 'c' THEN
                                    'CASCADE'
                                WHEN fk_info.confupdtype = 'd' THEN
                                    'SET DEFAULT'
                                WHEN fk_info.confupdtype = 'n' THEN
                                    'SET NULL'
                                END AS onUpdate FROM (
                                    SELECT
                                        fk_constraint.conname, fk_constraint.conrelid, fk_constraint.confrelid, fk_constraint.confkey, fk_cl.relname, fk_constraint.confmatchtype, fk_constraint.confdeltype, fk_constraint.confupdtype, array_agg(fk_attr.attname ORDER BY fk_attr.attname) AS columns FROM pg_constraint AS fk_constraint
                                    INNER JOIN pg_class fk_cl ON fk_constraint.confrelid = fk_cl.oid -- join the referenced table
                                    INNER JOIN pg_attribute fk_attr ON fk_attr.attrelid = fk_constraint.conrelid
                                        AND fk_attr.attnum = ANY (fk_constraint.conkey) -- join the columns of the referencing table
                                    WHERE
                                        fk_constraint.conrelid = t.oid
                                        AND fk_constraint.contype = 'f' GROUP BY fk_constraint.conrelid, fk_constraint.conname, fk_constraint.confrelid, fk_cl.relname, fk_constraint.confkey, fk_constraint.confmatchtype, fk_constraint.confdeltype, fk_constraint.confupdtype) AS fk_info
                                    INNER JOIN pg_attribute ref_attr ON ref_attr.attrelid = fk_info.confrelid
                                        AND ref_attr.attnum = ANY (fk_info.confkey) -- join the columns of the referenced table
                                GROUP BY fk_info.conname, fk_info.conrelid, fk_info.columns, fk_info.confrelid, fk_info.confmatchtype, fk_info.confdeltype, fk_info.confupdtype, fk_info.relname) AS fk_details)))), '{}'::json)
            FROM pg_class AS t
            INNER JOIN pg_namespace AS ns ON t.relnamespace = ns.oid
            LEFT JOIN pg_description AS descr ON t.oid = descr.objoid
                AND descr.objsubid = 0
            WHERE
                ns.nspname = schemaname
                AND t.relkind IN ('r', 'p') -- tables only (ignores views, materialized views & foreign tables)
))
    INTO
        tables;
    RETURN tables;
END;
$$;


--
-- Name: order_total(bigint); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.order_total(customer bigint) RETURNS numeric
    LANGUAGE sql STABLE
    AS $$ SELECT coalesce(sum(total), 0) FROM orders WHERE customer_id = customer $$;


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: migrations; Type: TABLE; Schema: pgroll; Owner: -
--

CREATE TABLE pgroll.migrations (
    schema name NOT NULL,
    name text NOT NULL,
    migration jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    parent text,
    done boolean DEFAULT false NOT NULL,
    resulting_schema jsonb DEFAULT '{}'::jsonb NOT NULL,
    migration_type character varying(32) DEFAULT 'pgroll'::character varying,
    CONSTRAINT migration_type_check CHECK (((migration_type)::text = ANY ((ARRAY['pgroll'::character varying, 'inferred'::character varying, 'baseline'::character varying])::text[])))
);


--
-- Name: pgroll_version; Type: TABLE; Schema: pgroll; Owner: -
--

CREATE TABLE pgroll.pgroll_version (
    version text NOT NULL,
    initialized_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);


--
-- Name: customers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.customers (
    id bigint NOT NULL,
    name text NOT NULL,
    email character varying(320) NOT NULL
);


--
-- Name: customers_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.customers_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: customers_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.customers_id_seq OWNED BY public.customers.id;


--
-- Name: orders; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.orders (
    id bigint NOT NULL,
    customer_id bigint NOT NULL,
    total numeric(12,2) NOT NULL,
    CONSTRAINT total_positive CHECK ((total >= (0)::numeric))
);


--
-- Name: orders_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.orders_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: orders_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.orders_id_seq OWNED BY public.orders.id;


--
-- Name: customers; Type: VIEW; Schema: public_03_order_total; Owner: -
--

CREATE VIEW public_03_order_total.customers WITH (security_invoker='true') AS
 SELECT id,
    name,
    email
   FROM public.customers;


--
-- Name: orders; Type: VIEW; Schema: public_03_order_total; Owner: -
--

CREATE VIEW public_03_order_total.orders WITH (security_invoker='true') AS
 SELECT id,
    total,
    customer_id
   FROM public.orders;


--
-- Name: customers id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.customers ALTER COLUMN id SET DEFAULT nextval('public.customers_id_seq'::regclass);


--
-- Name: orders id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.orders ALTER COLUMN id SET DEFAULT nextval('public.orders_id_seq'::regclass);


--
-- Name: customers id; Type: DEFAULT; Schema: public_03_order_total; Owner: -
--

ALTER TABLE ONLY public_03_order_total.customers ALTER COLUMN id SET DEFAULT nextval('public.customers_id_seq'::regclass);


--
-- Name: orders id; Type: DEFAULT; Schema: public_03_order_total; Owner: -
--

ALTER TABLE ONLY public_03_order_total.orders ALTER COLUMN id SET DEFAULT nextval('public.orders_id_seq'::regclass);


--
-- Data for Name: migrations; Type: TABLE DATA; Schema: pgroll; Owner: -
--

INSERT INTO pgroll.migrations VALUES ('public', '01_customers', '{"operations": [{"create_table": {"name": "customers", "columns": [{"pk": true, "name": "id", "type": "bigserial"}, {"name": "name", "type": "text"}, {"name": "email", "type": "varchar(320)", "unique": true}]}}]}', '2026-12-28 12:00:39.172351+00', '2026-12-28 12:00:39.172351+00', NULL, true, '{"name": "public", "tables": {"customers": {"oid": "344258", "name": "customers", "columns": {"id": {"name": "id", "type": "bigint", "unique": true, "default": "nextval(''public.customers_id_seq''::regclass)", "nullable": false, "postgrestype": "base"}, "name": {"name": "name", "type": "text", "unique": false, "nullable": false, "postgrestype": "base"}, "email": {"name": "email", "type": "varchar(320)", "unique": true, "nullable": false, "postgrestype": "base"}}, "indexes": {"customers_pkey": {"name": "customers_pkey", "method": "btree", "unique": true, "columns": ["id"], "exclusion": false, "definition": "CREATE UNIQUE INDEX customers_pkey ON public.customers USING btree (id)"}, "customers_email_key": {"name": "customers_email_key", "method": "btree", "unique": true, "columns": ["email"], "exclusion": false, "definition": "CREATE UNIQUE INDEX customers_email_key ON public.customers USING btree (email)"}}, "primaryKey": ["id"], "uniqueConstraints": {"customers_email_key": {"name": "customers_email_key", "columns": ["email"]}}}}}', 'pgroll');
INSERT INTO pgroll.migrations VALUES ('public', '02_orders', '{"operations": [{"create_table": {"name": "orders", "columns": [{"pk": true, "name": "id", "type": "bigserial"}, {"name": "customer_id", "type": "bigint", "references": {"name": "orders_customer", "table": "customers", "column": "id"}}, {"name": "total", "type": "numeric(12,2)", "check": {"name": "total_positive", "constraint": "total >= 0"}}]}}, {"create_index": {"name": "orders_by_customer", "table": "orders", "columns": [{"column": "customer_id"}]}}]}', '2026-12-28 12:00:39.243676+00', '2026-12-28 12:00:39.243676+00', '01_customers', true, '{"name": "public", "tables": {"orders": {"oid": "344274", "name": "orders", "columns": {"id": {"name": "id", "type": "bigint", "unique": true, "default": "nextval(''public.orders_id_seq''::regclass)", "nullable": false, "postgrestype": "base"}, "total": {"name": "total", "type": "numeric(12,2)", "unique": false, "nullable": false, "postgrestype": "base"}, "customer_id": {"name": "customer_id", "type": "bigint", "unique": false, "nullable": false, "postgrestype": "base"}}, "indexes": {"orders_pkey": {"name": "orders_pkey", "method": "btree", "unique": true, "columns": ["id"], "exclusion": false, "definition": "CREATE UNIQUE INDEX orders_pkey ON public.orders USING btree (id)"}, "orders_by_customer": {"name": "orders_by_customer", "method": "btree", "unique": false, "columns": ["customer_id"], "exclusion": false, "definition": "CREATE INDEX orders_by_customer ON public.orders USING btree (customer_id)"}}, "primaryKey": ["id"], "foreignKeys": {"orders_customer": {"name": "orders_customer", "columns": ["customer_id"], "onDelete": "NO ACTION", "onUpdate": "NO ACTION", "matchType": "SIMPLE", "referencedTable": "customers", "referencedColumns": ["id"]}}, "checkConstraints": {"total_positive": {"name": "total_positive", "columns": ["total"], "noInherit": false, "definition": "CHECK ((total >= (0)::numeric))"}}}, "customers": {"oid": "344258", "name": "customers", "columns": {"id": {"name": "id", "type": "bigint", "unique": true, "default": "nextval(''public.customers_id_seq''::regclass)", "nullable": false, "postgrestype": "base"}, "name": {"name": "name", "type": "text", "unique": false, "nullable": false, "postgrestype": "base"}, "email": {"name": "email", "type": "varchar(320)", "unique": true, "nullable": false, "postgrestype": "base"}}, "indexes": {"customers_pkey": {"name": "customers_pkey", "method": "btree", "unique": true, "columns": ["id"], "exclusion": false, "definition": "CREATE UNIQUE INDEX customers_pkey ON public.customers USING btree (id)"}, "customers_email_key": {"name": "customers_email_key", "method": "btree", "unique": true, "columns": ["email"], "exclusion": false, "definition": "CREATE UNIQUE INDEX customers_email_key ON public.customers USING btree (email)"}}, "primaryKey": ["id"], "uniqueConstraints": {"customers_email_key": {"name": "customers_email_key", "columns": ["email"]}}}}}', 'pgroll');
INSERT INTO pgroll.migrations VALUES ('public', '03_order_total', '{"operations": [{"sql": {"up": "CREATE FUNCTION order_total(customer bigint) RETURNS numeric LANGUAGE sql STABLE AS $$ SELECT coalesce(sum(total), 0) FROM orders WHERE customer_id = customer $$", "down": "DROP FUNCTION order_total(bigint)"}}]}', '2026-12-28 12:00:39.305368+00', '2026-12-28 12:00:39.305368+00', '02_orders', true, '{"name": "public", "tables": {"orders": {"oid": "344274", "name": "orders", "columns": {"id": {"name": "id", "type": "bigint", "unique": true, "default": "nextval(''public.orders_id_seq''::regclass)", "nullable": false, "postgrestype": "base"}, "total": {"name": "total", "type": "numeric(12,2)", "unique": false, "nullable": false, "postgrestype": "base"}, "customer_id": {"name": "customer_id", "type": "bigint", "unique": false, "nullable": false, "postgrestype": "base"}}, "indexes": {"orders_pkey": {"name": "orders_pkey", "method": "btree", "unique": true, "columns": ["id"], "exclusion": false, "definition": "CREATE UNIQUE INDEX orders_pkey ON public.orders USING btree (id)"}, "orders_by_customer": {"name": "orders_by_customer", "method": "btree", "unique": false, "columns": ["customer_id"], "exclusion": false, "definition": "CREATE INDEX orders_by_customer ON public.orders USING btree (customer_id)"}}, "primaryKey": ["id"], "foreignKeys": {"orders_customer": {"name": "orders_customer", "columns": ["customer_id"], "onDelete": "NO ACTION", "onUpdate": "NO ACTION", "matchType": "SIMPLE", "referencedTable": "customers", "referencedColumns": ["id"]}}, "checkConstraints": {"total_positive": {"name": "total_positive", "columns": ["total"], "noInherit": false, "definition": "CHECK ((total >= (0)::numeric))"}}}, "customers": {"oid": "344258", "name": "customers", "columns": {"id": {"name": "id", "type": "bigint", "unique": true, "default": "nextval(''public.customers_id_seq''::regclass)", "nullable": false, "postgrestype": "base"}, "name": {"name": "name", "type": "text", "unique": false, "nullable": false, "postgrestype": "base"}, "email": {"name": "email", "type": "varchar(320)", "unique": true, "nullable": false, "postgrestype": "base"}}, "indexes": {"customers_pkey": {"name": "customers_pkey", "method": "btree", "unique": true, "columns": ["id"], "exclusion": false, "definition": "CREATE UNIQUE INDEX customers_pkey ON public.customers USING btree (id)"}, "customers_email_key": {"name": "customers_email_key", "method": "btree", "unique": true, "columns": ["email"], "exclusion": false, "definition": "CREATE UNIQUE INDEX customers_email_key ON public.customers USING btree (email)"}}, "primaryKey": ["id"], "uniqueConstraints": {"customers_email_key": {"name": "customers_email_key", "columns": ["email"]}}}}}', 'pgroll');


--
-- Data for Name: pgroll_version; Type: TABLE DATA; Schema: pgroll; Owner: -
--

INSERT INTO pgroll.pgroll_version VALUES ('0.16.3', '2026-12-28 12:00:38.984231+00');


--
-- Data for Name: customers; Type: TABLE DATA; Schema: public; Owner: -
--



--
-- Data for Name: orders; Type: TABLE DATA; Schema: public; Owner: -
--



--
-- Name: customers_id_seq; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.customers_id_seq', 1, false);


--
-- Name: orders_id_seq; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.orders_id_seq', 1, false);


--
-- Name: migrations migrations_pkey; Type: CONSTRAINT; Schema: pgroll; Owner: -
--

ALTER TABLE ONLY pgroll.migrations
    ADD CONSTRAINT migrations_pkey PRIMARY KEY (schema, name);


--
-- Name: pgroll_version pgroll_version_pkey; Type: CONSTRAINT; Schema: pgroll; Owner: -
--

ALTER TABLE ONLY pgroll.pgroll_version
    ADD CONSTRAINT pgroll_version_pkey PRIMARY KEY (version);


--
-- Name: customers customers_email_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.customers
    ADD CONSTRAINT customers_email_key UNIQUE (email);


--
-- Name: customers customers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.customers
    ADD CONSTRAINT customers_pkey PRIMARY KEY (id);


--
-- Name: orders orders_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.orders
    ADD CONSTRAINT orders_pkey PRIMARY KEY (id);


--
-- Name: history_is_linear; Type: INDEX; Schema: pgroll; Owner: -
--

CREATE UNIQUE INDEX history_is_linear ON pgroll.migrations USING btree (schema, parent);


--
-- Name: only_first_migration_without_parent; Type: INDEX; Schema: pgroll; Owner: -
--

CREATE UNIQUE INDEX only_first_migration_without_parent ON pgroll.migrations USING btree (schema) WHERE (parent IS NULL);


--
-- Name: only_one_active; Type: INDEX; Schema: pgroll; Owner: -
--

CREATE UNIQUE INDEX only_one_active ON pgroll.migrations USING btree (schema, name, done) WHERE (done = false);


--
-- Name: orders_by_customer; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX orders_by_customer ON public.orders USING btree (customer_id);


--
-- Name: migrations migrations_schema_parent_fkey; Type: FK CONSTRAINT; Schema: pgroll; Owner: -
--

ALTER TABLE ONLY pgroll.migrations
    ADD CONSTRAINT migrations_schema_parent_fkey FOREIGN KEY (schema, parent) REFERENCES pgroll.migrations(schema, name);


--
-- Name: orders orders_customer; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.orders
    ADD CONSTRAINT orders_customer FOREIGN KEY (customer_id) REFERENCES public.customers(id);


--
-- Name: pg_roll_handle_ddl; Type: EVENT TRIGGER; Schema: -; Owner: -
--

CREATE EVENT TRIGGER pg_roll_handle_ddl ON ddl_command_end
   EXECUTE FUNCTION pgroll.raw_migration();


--
-- Name: pg_roll_handle_drop; Type: EVENT TRIGGER; Schema: -; Owner: -
--

CREATE EVENT TRIGGER pg_roll_handle_drop ON sql_drop
   EXECUTE FUNCTION pgroll.raw_migration();


--
-- PostgreSQL database dump complete
--
