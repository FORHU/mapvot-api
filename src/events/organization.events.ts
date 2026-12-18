import { Server } from "socket.io";
import logger from "../utils/logger";

const log = logger.child({ scope: "socket" });

export default (io: Server) => {
  const namespace = io.of(/^\/organizations-owner-[0-9a-fA-F]{24}$/);

  namespace.on("connection", (socket) => {
    log.debug("client connected", { namespace: socket.nsp.name, socketId: socket.id });

    socket.on("disconnect", () => {
      log.debug("client disconnected", { namespace: socket.nsp.name, socketId: socket.id });
    });
  });
};
