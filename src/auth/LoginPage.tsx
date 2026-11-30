import { useState, type FormEvent } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import { Button, Field, FormError, Input, PasswordInput } from '../components/ui'
import { APP_NAME } from '../lib/brand'
import { AuthLayout } from './AuthLayout'
import { useAuth } from './AuthProvider'

/** `/login` for firms, `/superadmin` (platform) for Leafclutch staff. The server keeps each account to its own page. */
export function LoginPage({ platform = false }: { platform?: boolean }) {
  const navigate = useNavigate()
  const { signIn } = useAuth()
  const from = (useLocation().state as { from?: string } | null)?.from
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const form = new FormData(e.currentTarget)
    setBusy(true)
    setError(null)
    try {
      await signIn(String(form.get('email')).trim(), String(form.get('password')), platform)
      navigate(from ?? (platform ? '/platform' : '/'), { replace: true })
    } catch (err) {
      setError(err)
      setBusy(false)
    }
  }

  return (
    <AuthLayout
      platform={platform}
      title={platform ? 'Super admin login' : 'Log in'}
      subtitle={platform ? `For ${APP_NAME} support staff at Leafclutch.` : 'Use the email and password your firm owner gave you.'}
      footer={
        platform ? (
          <>
            Firm owner or site staff?{' '}
            <Link to="/login" className="font-semibold text-text underline underline-offset-4">
              Log in here
            </Link>
          </>
        ) : (
          `Forgot your password? Ask your firm owner to reset it. Owners can ask ${APP_NAME} support.`
        )
      }
    >
      <form onSubmit={submit} className="flex flex-col gap-4">
        <Field label="Email">{(id) => <Input id={id} name="email" type="email" autoComplete="email" required />}</Field>
        <Field label="Password">{(id) => <PasswordInput id={id} name="password" autoComplete="current-password" required />}</Field>
        <FormError error={error} />
        <Button type="submit" busy={busy} className="w-full">
          Log in
        </Button>
      </form>
    </AuthLayout>
  )
}
