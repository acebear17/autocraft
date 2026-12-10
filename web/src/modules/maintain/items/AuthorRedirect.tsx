// An author's page is the Items list filtered to the author.
import { Navigate, useParams } from "react-router-dom";
import { itemsPath } from "../../../lib/links";

export function AuthorRedirect() {
  const { login } = useParams();
  return <Navigate replace to={login ? itemsPath(`author:${login}`) : "/items"} />;
}
