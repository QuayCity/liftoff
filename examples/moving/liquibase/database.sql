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
-- Name: sales; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA sales;


--
-- Name: order_status; Type: TYPE; Schema: sales; Owner: -
--

CREATE TYPE sales.order_status AS ENUM (
    'new',
    'paid',
    'sent'
);


--
-- Name: order_total(bigint); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.order_total(customer bigint) RETURNS numeric
    LANGUAGE plpgsql STABLE
    AS $$
DECLARE
    result numeric;
BEGIN
    SELECT coalesce(sum(total), 0) INTO result FROM sales.orders WHERE customer_id = customer;
    RETURN result;
END;
$$;


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: customers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.customers (
    id bigint NOT NULL,
    name text NOT NULL,
    email text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: customers_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.customers ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.customers_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: databasechangelog; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.databasechangelog (
    id character varying(255) NOT NULL,
    author character varying(255) NOT NULL,
    filename character varying(255) NOT NULL,
    dateexecuted timestamp without time zone NOT NULL,
    orderexecuted integer NOT NULL,
    exectype character varying(10) NOT NULL,
    md5sum character varying(35),
    description character varying(255),
    comments character varying(255),
    tag character varying(255),
    liquibase character varying(20),
    contexts character varying(255),
    labels character varying(255),
    deployment_id character varying(10)
);


--
-- Name: databasechangeloglock; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.databasechangeloglock (
    id integer NOT NULL,
    locked boolean NOT NULL,
    lockgranted timestamp without time zone,
    lockedby character varying(255)
);


--
-- Name: customer_totals; Type: VIEW; Schema: sales; Owner: -
--

CREATE VIEW sales.customer_totals AS
 SELECT id,
    name,
    sales.order_total(id) AS total
   FROM public.customers;


--
-- Name: orders; Type: TABLE; Schema: sales; Owner: -
--

CREATE TABLE sales.orders (
    id bigint NOT NULL,
    customer_id bigint NOT NULL,
    status sales.order_status DEFAULT 'new'::sales.order_status NOT NULL,
    total numeric(12,2) NOT NULL,
    CONSTRAINT orders_total_check CHECK ((total >= (0)::numeric))
);


--
-- Name: orders_id_seq; Type: SEQUENCE; Schema: sales; Owner: -
--

CREATE SEQUENCE sales.orders_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: orders_id_seq; Type: SEQUENCE OWNED BY; Schema: sales; Owner: -
--

ALTER SEQUENCE sales.orders_id_seq OWNED BY sales.orders.id;


--
-- Name: orders id; Type: DEFAULT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.orders ALTER COLUMN id SET DEFAULT nextval('sales.orders_id_seq'::regclass);


--
-- Data for Name: customers; Type: TABLE DATA; Schema: public; Owner: -
--

INSERT INTO public.customers OVERRIDING SYSTEM VALUE VALUES (1, 'Ada', 'ada@example.com', '2026-12-28 11:53:13.08177+00');
INSERT INTO public.customers OVERRIDING SYSTEM VALUE VALUES (2, 'Zoë', 'zoe@example.com', '2026-12-28 11:53:13.08177+00');


--
-- Data for Name: databasechangelog; Type: TABLE DATA; Schema: public; Owner: -
--

INSERT INTO public.databasechangelog VALUES ('customers', 'sam', 'db/releases/001-shop.sql', '2026-12-28 11:53:13.016255', 1, 'EXECUTED', '9:cee31577437e1248a2190c0ab5c7e50e', 'sql', '', NULL, '4.33.0', NULL, NULL, '8458790662');
INSERT INTO public.databasechangelog VALUES ('sales-schema', 'sam', 'db/releases/001-shop.sql', '2026-12-28 11:53:13.027401', 2, 'EXECUTED', '9:752009a6973aadd0254b67f4d690570c', 'sql', '', NULL, '4.33.0', NULL, NULL, '8458790662');
INSERT INTO public.databasechangelog VALUES ('orders', 'kim', 'db/releases/001-shop.sql', '2026-12-28 11:53:13.055554', 3, 'EXECUTED', '9:53182cedbd0e3e00a17263db103b72be', 'sql', '', NULL, '4.33.0', NULL, NULL, '8458790662');
INSERT INTO public.databasechangelog VALUES ('order-total', 'kim', 'db/releases/001-shop.sql', '2026-12-28 11:53:13.066811', 4, 'EXECUTED', '9:522827d8a79e5091bc3887644ceebf26', 'sql', '', NULL, '4.33.0', NULL, NULL, '8458790662');
INSERT INTO public.databasechangelog VALUES ('customer-totals', 'sam', 'db/later/002-reports.sql', '2026-12-28 11:53:13.076721', 5, 'EXECUTED', '9:a4f92cdfeb388d16a5a9093c1b7a9513', 'sql', '', NULL, '4.33.0', NULL, NULL, '8458790662');
INSERT INTO public.databasechangelog VALUES ('test-customers', 'sam', 'db/later/002-reports.sql', '2026-12-28 11:53:13.088067', 6, 'EXECUTED', '9:1f47448b8e3dc82b86f00748a90bbe2c', 'sql', '', NULL, '4.33.0', 'test', NULL, '8458790662');


--
-- Data for Name: databasechangeloglock; Type: TABLE DATA; Schema: public; Owner: -
--

INSERT INTO public.databasechangeloglock VALUES (1, false, NULL, NULL);


--
-- Data for Name: orders; Type: TABLE DATA; Schema: sales; Owner: -
--



--
-- Name: customers_id_seq; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.customers_id_seq', 2, true);


--
-- Name: orders_id_seq; Type: SEQUENCE SET; Schema: sales; Owner: -
--

SELECT pg_catalog.setval('sales.orders_id_seq', 1, false);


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
-- Name: databasechangeloglock databasechangeloglock_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.databasechangeloglock
    ADD CONSTRAINT databasechangeloglock_pkey PRIMARY KEY (id);


--
-- Name: orders orders_pkey; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.orders
    ADD CONSTRAINT orders_pkey PRIMARY KEY (id);


--
-- Name: orders_open; Type: INDEX; Schema: sales; Owner: -
--

CREATE INDEX orders_open ON sales.orders USING btree (customer_id) WHERE (status = 'new'::sales.order_status);


--
-- Name: orders orders_customer_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.orders
    ADD CONSTRAINT orders_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id);


--
-- PostgreSQL database dump complete
--
