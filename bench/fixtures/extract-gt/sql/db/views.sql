\i schema.sql
-- decoy_audit must never link

CREATE VIEW active_users AS
SELECT id, email FROM users;

CREATE TABLE orders (
    id INT PRIMARY KEY,
    user_id INT REFERENCES users(id)
);
