const path = require("path");
const dotenv = require("dotenv");

dotenv.config({
    path: path.join(__dirname, "..", ".env.test"),
    override: true
});

process.env.NODE_ENV = "test";
process.env.PORT = "3001";

if (process.env.DB_NAME !== "socialapp_test") {
    console.error(
        "REFUSING TO START: test API must use socialapp_test"
    );
    process.exit(1);
}

console.log("Starting isolated Basubasa test API");
console.log("Database:", process.env.DB_NAME);
console.log("Address: 127.0.0.1:3001");

require("../server").start();
