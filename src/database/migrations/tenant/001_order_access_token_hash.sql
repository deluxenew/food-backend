-- 001_order_access_token_hash.sql — гостевой токен заказа: plaintext → sha256-хеш.
-- Plaintext в БД не храним: токен возвращается клиенту ОДИН раз в ответе создания.
-- sha256(bytea) — встроенная функция PostgreSQL 11+, расширение не нужно.

ALTER TABLE orders ADD COLUMN customer_access_token_hash varchar(64);

UPDATE orders
SET customer_access_token_hash = encode(sha256(convert_to(customer_access_token, 'UTF8')), 'hex')
WHERE customer_access_token IS NOT NULL;

ALTER TABLE orders DROP COLUMN customer_access_token;

CREATE INDEX orders_access_token_hash_idx ON orders (customer_access_token_hash);