import { MySQL } from 'mysql-database-typescript';

const db = await MySQL.open();
try {
  db.exec(`
    CREATE TABLE products (
      id INT AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(80) UNIQUE NOT NULL,
      price DECIMAL(10,2) NOT NULL CHECK (price >= 0)
    );
    CREATE INDEX prices ON products(price);
  `);

  const add = db.prepare('INSERT INTO products(name, price) VALUES (?, ?)');
  add.query(['Tea', '3.50']);
  add.query(['Coffee', '4.25']);

  const byPrice = db.prepare(
    'SELECT name, price FROM products WHERE price >= ? ORDER BY price',
  );
  console.log(byPrice.query(['4.00']).rows); // [{ name: 'Coffee', price: '4.25' }]
  console.log(byPrice.query(['3.50']).rows.length); // 2
} finally {
  await db.close();
}
