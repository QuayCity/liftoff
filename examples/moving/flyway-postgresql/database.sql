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
-- Name: audit; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA audit;


--
-- Name: reports; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA reports;


--
-- Name: shop; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA shop;


--
-- Name: email; Type: DOMAIN; Schema: shop; Owner: -
--

CREATE DOMAIN shop.email AS text
	CONSTRAINT email_check CHECK ((VALUE ~ '@'::text));


--
-- Name: order_status; Type: TYPE; Schema: shop; Owner: -
--

CREATE TYPE shop.order_status AS ENUM (
    'new',
    'paid',
    'sent'
);


--
-- Name: log_change(); Type: FUNCTION; Schema: audit; Owner: -
--

CREATE FUNCTION audit.log_change() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    INSERT INTO audit.changes (table_name, row_data) VALUES (TG_TABLE_NAME, to_jsonb(NEW));
    RETURN NEW;
END;
$$;


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: changes; Type: TABLE; Schema: audit; Owner: -
--

CREATE TABLE audit.changes (
    id bigint NOT NULL,
    table_name text NOT NULL,
    row_data jsonb NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: changes_id_seq; Type: SEQUENCE; Schema: audit; Owner: -
--

ALTER TABLE audit.changes ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME audit.changes_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: orders; Type: TABLE; Schema: shop; Owner: -
--

CREATE TABLE shop.orders (
    id bigint NOT NULL,
    customer_id bigint NOT NULL,
    status shop.order_status DEFAULT 'new'::shop.order_status NOT NULL,
    currency character(3) DEFAULT 'EUR'::bpchar NOT NULL,
    total numeric(12,2) NOT NULL,
    CONSTRAINT total_positive CHECK ((total >= (0)::numeric))
);


--
-- Name: totals; Type: MATERIALIZED VIEW; Schema: reports; Owner: -
--

CREATE MATERIALIZED VIEW reports.totals AS
 SELECT customer_id,
    sum(total) AS total
   FROM shop.orders
  GROUP BY customer_id
  WITH NO DATA;


--
-- Name: customers; Type: TABLE; Schema: shop; Owner: -
--

CREATE TABLE shop.customers (
    id bigint NOT NULL,
    name text NOT NULL,
    email shop.email NOT NULL,
    settings jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: customers_id_seq; Type: SEQUENCE; Schema: shop; Owner: -
--

ALTER TABLE shop.customers ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME shop.customers_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: open_orders; Type: VIEW; Schema: shop; Owner: -
--

CREATE VIEW shop.open_orders AS
 SELECT o.id,
    c.name,
    o.total
   FROM (shop.orders o
     JOIN shop.customers c ON ((c.id = o.customer_id)))
  WHERE (o.status = 'new'::shop.order_status);


--
-- Name: orders_id_seq; Type: SEQUENCE; Schema: shop; Owner: -
--

CREATE SEQUENCE shop.orders_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: orders_id_seq; Type: SEQUENCE OWNED BY; Schema: shop; Owner: -
--

ALTER SEQUENCE shop.orders_id_seq OWNED BY shop.orders.id;


--
-- Name: schema_version; Type: TABLE; Schema: shop; Owner: -
--

CREATE TABLE shop.schema_version (
    installed_rank integer NOT NULL,
    version character varying(50),
    description character varying(200) NOT NULL,
    type character varying(20) NOT NULL,
    script character varying(1000) NOT NULL,
    checksum integer,
    installed_by character varying(100) NOT NULL,
    installed_on timestamp without time zone DEFAULT now() NOT NULL,
    execution_time integer NOT NULL,
    success boolean NOT NULL
);


--
-- Name: orders id; Type: DEFAULT; Schema: shop; Owner: -
--

ALTER TABLE ONLY shop.orders ALTER COLUMN id SET DEFAULT nextval('shop.orders_id_seq'::regclass);


--
-- Data for Name: changes; Type: TABLE DATA; Schema: audit; Owner: -
--



--
-- Data for Name: customers; Type: TABLE DATA; Schema: shop; Owner: -
--



--
-- Data for Name: orders; Type: TABLE DATA; Schema: shop; Owner: -
--



--
-- Data for Name: schema_version; Type: TABLE DATA; Schema: shop; Owner: -
--

INSERT INTO shop.schema_version VALUES (0, NULL, '<< Flyway Schema Creation >>', 'SCHEMA', '"shop","audit"', NULL, 'postgres', '2026-12-28 11:53:08.199649', 0, true);
INSERT INTO shop.schema_version VALUES (1, '1.0', 'tables', 'SQL', '1.0/V1.0__tables.sql', -1339409033, 'postgres', '2026-12-28 11:53:08.263756', 42, true);
INSERT INTO shop.schema_version VALUES (2, '1.1', 'audit', 'SQL', '1.0/V1.1__audit.sql', -143905201, 'postgres', '2026-12-28 11:53:08.346395', 15, true);
INSERT INTO shop.schema_version VALUES (3, '2.0', 'reports', 'SQL', '2.0/V2.0__reports.sql', -2087299972, 'postgres', '2026-12-28 11:53:08.377857', 14, true);
INSERT INTO shop.schema_version VALUES (4, NULL, 'open orders', 'SQL', 'R__open_orders.sql', 1104031758, 'postgres', '2026-12-28 11:53:08.417557', 6, true);


--
-- Name: changes_id_seq; Type: SEQUENCE SET; Schema: audit; Owner: -
--

SELECT pg_catalog.setval('audit.changes_id_seq', 1, false);


--
-- Name: customers_id_seq; Type: SEQUENCE SET; Schema: shop; Owner: -
--

SELECT pg_catalog.setval('shop.customers_id_seq', 1, false);


--
-- Name: orders_id_seq; Type: SEQUENCE SET; Schema: shop; Owner: -
--

SELECT pg_catalog.setval('shop.orders_id_seq', 1, false);


--
-- Name: changes changes_pkey; Type: CONSTRAINT; Schema: audit; Owner: -
--

ALTER TABLE ONLY audit.changes
    ADD CONSTRAINT changes_pkey PRIMARY KEY (id);


--
-- Name: customers customers_email_key; Type: CONSTRAINT; Schema: shop; Owner: -
--

ALTER TABLE ONLY shop.customers
    ADD CONSTRAINT customers_email_key UNIQUE (email);


--
-- Name: customers customers_pkey; Type: CONSTRAINT; Schema: shop; Owner: -
--

ALTER TABLE ONLY shop.customers
    ADD CONSTRAINT customers_pkey PRIMARY KEY (id);


--
-- Name: orders orders_pkey; Type: CONSTRAINT; Schema: shop; Owner: -
--

ALTER TABLE ONLY shop.orders
    ADD CONSTRAINT orders_pkey PRIMARY KEY (id);


--
-- Name: schema_version schema_version_pk; Type: CONSTRAINT; Schema: shop; Owner: -
--

ALTER TABLE ONLY shop.schema_version
    ADD CONSTRAINT schema_version_pk PRIMARY KEY (installed_rank);


--
-- Name: totals_customer; Type: INDEX; Schema: reports; Owner: -
--

CREATE UNIQUE INDEX totals_customer ON reports.totals USING btree (customer_id);


--
-- Name: orders_open; Type: INDEX; Schema: shop; Owner: -
--

CREATE INDEX orders_open ON shop.orders USING btree (customer_id) WHERE (status = 'new'::shop.order_status);


--
-- Name: schema_version_s_idx; Type: INDEX; Schema: shop; Owner: -
--

CREATE INDEX schema_version_s_idx ON shop.schema_version USING btree (success);


--
-- Name: orders orders_audit; Type: TRIGGER; Schema: shop; Owner: -
--

CREATE TRIGGER orders_audit AFTER INSERT OR UPDATE ON shop.orders FOR EACH ROW EXECUTE FUNCTION audit.log_change();


--
-- Name: orders orders_customer_id_fkey; Type: FK CONSTRAINT; Schema: shop; Owner: -
--

ALTER TABLE ONLY shop.orders
    ADD CONSTRAINT orders_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES shop.customers(id) ON DELETE CASCADE;


--
-- Name: totals; Type: MATERIALIZED VIEW DATA; Schema: reports; Owner: -
--

REFRESH MATERIALIZED VIEW reports.totals;


--
-- PostgreSQL database dump complete
--
