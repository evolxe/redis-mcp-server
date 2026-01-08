// Helper script to stop the server on port 8080
import { execSync } from "child_process";

const port = process.env.PORT ?? 8080;

try {
  // Find process using the port
  const netstatOutput = execSync(`netstat -ano | findstr :${port}`).toString();
  const match = netstatOutput.match(/LISTENING\s+(\d+)/);
  
  if (match && match[1]) {
    const pid = match[1];
    console.log(`Stopping server process ${pid} on port ${port}...`);
    execSync(`taskkill /F /PID ${pid}`, { stdio: "inherit" });
    console.log("Server stopped successfully");
  } else {
    console.log(`No server found listening on port ${port}`);
  }
} catch (error) {
  if (error.status === 1) {
    // netstat or taskkill returned non-zero (process not found)
    console.log(`No server found listening on port ${port}`);
  } else {
    console.error("Error stopping server:", error.message);
    process.exit(1);
  }
}
