const http = require("http");

const port = process.env.PORT || 3000;

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end("<h1>Hello, Docker!</h1><p>服务已成功启动 🎉</p>");
});

server.listen(port, "0.0.0.0", () => {
  console.log(`Server running on port ${port}`);
});
